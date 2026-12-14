// ESP32 de setor do AquiIoT, configuravel pela interface web ("Adicionar setor").
// A identificacao, as redes e os sensores ligados ficam na flash (ConfigSetor);
// campo vazio usa o padrao deste .bin (PADRAO_*).
//
// Wi-Fi em dois modos: cria a rede invisivel dos chaveiros (recebe POST /presenca)
// e conecta na rede com acesso ao backend (envia no padrao PPSSAATTNN).
// Avisos sonoros vem da fila do servidor (GET /api/avisos/<id>): texto toca o
// buzzer; audio gravado no painel (PCM 8 bits, 8 kHz) toca no alto-falante (DAC2).
//
// Funcionamento:
//   - um timer (esp_timer) dispara a cada 2 s e so liga a flag horaDeEnviar
//     (nada de HTTP dentro do callback do timer);
//   - o loop atende os chaveiros, confere quem saiu, le os sensores, toca o
//     buzzer, solta o audio que terminou e, com a flag ligada, chama enviarCiclo(),
//     que manda tudo ao servidor;
//   - o audio toca por interrupcao de um timer de hardware (uma amostra no DAC a
//     cada 125 us), entao o loop continua atendendo os chaveiros enquanto toca.
#include <WiFi.h>
#include <WebServer.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include <DHT.h>
#include <esp_arduino_version.h>
#include <esp_partition.h>
#include <esp_timer.h>
#include <esp_wifi.h>
#include <esp_wifi_ap_get_sta_list.h>
#include <esp_heap_caps.h>
#include <hal/dac_ll.h>

// Rede com internet e backend padrao vem de segredos.h
#if __has_include("segredos.h")
#include "segredos.h"
#else
const char* WIFI_SSID = "";
const char* WIFI_SENHA = "";
const char* URL_BACKEND = "";
#endif

// Padroes (aba Basica)
const char* PADRAO_LOCAL = "010302"; // PPSSAA: 01 hospital, 03 enfermaria, 02 ala B
const char* PADRAO_NUMERO = "01";    // NN do ESP32 na area
const char* PADRAO_REDE_CHAVEIROS = "AquiIoT_Setor_01";
const char* PADRAO_SENHA_CHAVEIROS = "12345678";
const char* PADRAO_CHAVE_DISPOSITIVO = "MUDE_ESTA_CHAVE_DOS_CHAVEIROS";

// Sensores (bits do campo "sensores"). Ligacoes fixas:
//   LDR GPIO34 (3V3-LDR-GPIO34-10k-GND) | microfone GPIO35 (AO)
//   DHT11 ou termistor GPIO32 (3V3-NTC-GPIO32-10k ou 1k-GND) | buzzer passivo GPIO25 (1k)
//   alto-falante GPIO26 (DAC2): GPIO26-1k-(+)10uF(-)-ponta do P3 da caixa ativa; malha no GND
const uint8_t SENSOR_LDR = 0x01, SENSOR_MICROFONE = 0x02, SENSOR_DHT11 = 0x04, SENSOR_TERMISTOR = 0x08,
              SENSOR_BUZZER = 0x10, SENSOR_NTC_1K = 0x20, SENSOR_ALTOFALANTE = 0x40, SENSORES_POR_BITS = 0x80;
const uint8_t PADRAO_SENSORES = SENSOR_LDR | SENSOR_MICROFONE | SENSOR_DHT11;
const uint8_t SENSORES_LEITURA = SENSOR_LDR | SENSOR_MICROFONE | SENSOR_DHT11 | SENSOR_TERMISTOR;
const int PINO_LDR = 34, PINO_MICROFONE = 35, PINO_DHT = 32, PINO_BUZZER = 25, PINO_ALTOFALANTE = 26;

// Termistor NTC 10 kOhm, B = 3950
const float NTC_R0 = 10000.0f, NTC_BETA = 3950.0f, NTC_VCC_MV = 3300.0f, NTC_MAX_MV_0DB = 950.0f;
const int NTC_AMOSTRAS = 16;

// Tempos
const uint64_t INTERVALO_ENVIO_MS = 2000;            // timer: um ciclo de envio
const unsigned long INTERVALO_SENSORES_MS = 2000;    // envio dos sensores (30000 = como antes)
const unsigned long INTERVALO_TEMPERATURA_MS = 2000; // limite do DHT11
const unsigned long PRESENCA_EXPIRA_MS = 15000;      // chaveiro manda a cada 5 s; 3 perdidos = saiu
const unsigned long REENVIO_PRESENCA_MS = 10000;     // presenca sem mudanca; backend: offline apos 120 s
const uint16_t TIMEOUT_BACKEND_MS = 5000;            // HTTPS: handshake TLS leva 1-2 s
const unsigned long ESPERA_APOS_FALHA_MS = 5000;     // depois de uma falha, pula os ciclos por 5 s
const unsigned long DURACAO_BIP_MS = 300;
const int BIPS_AVISO = 3;

// Audio do painel: PCM sem sinal, 8 bits, mono. O servidor limita a 10 s (80 kB).
const uint32_t AUDIO_TAXA_PADRAO = 8000;
const size_t AUDIO_MAX_BYTES = 80000;
const size_t AUDIO_RESERVA_RAM = 32 * 1024; // deixa RAM para o TLS e o Wi-Fi

const int MAX_CHAVEIROS = 8, MAX_CLIENTES_WIFI = 4, MARGEM_RSSI_DB = 5;
const wifi_power_t POTENCIAS[] = {WIFI_POWER_19_5dBm, WIFI_POWER_11dBm, WIFI_POWER_5dBm, WIFI_POWER_2dBm};

// Configuracao no inicio da particao "spiffs" (0x290000). A interface monta este
// bloco byte a byte (servidor/front/src/services/serial.js): nao mude o layout.
const uint32_t MAGICO_CONFIG = 0x31534941; // "AIS1"
struct ConfigSetor {
  uint32_t magico;
  char local[7], numero[3], rede[33], senha[65], url[129], redeChaveiros[33], senhaChaveiros[65],
      chave[65], chaveServidor[65]; // chaveServidor: era do POST /aviso local, nao usada
  uint8_t sensores;   // 0x80 | bits SENSOR_*; antigo: 0 = padrao, 1 = ligados, 2 = desligados
  uint8_t rssiMinimo; // 0 = sem limite; N = ignora chaveiros abaixo de -N dBm
  uint8_t potencia;   // 0 maxima, 1 media, 2 baixa, 3 minima
  uint32_t soma;      // FNV-1a do resto
};
static_assert(offsetof(ConfigSetor, soma) == 472 && sizeof(ConfigSetor) == 476, "layout da ConfigSetor mudou");

String codigoLocal, espId, redeSta, senhaSta, urlBackend, redeChaveiros, senhaChaveiros, chaveDispositivo;
uint8_t sensores = PADRAO_SENSORES;
int rssiMinimo = 0; // dBm (negativo); 0 = sem limite
uint8_t potencia = 0;

struct Chaveiro {
  String id, nome;
  int rssi = 0;
  uint8_t mac[6] = {0};
  bool temMac = false, presente = false;
  bool saidaPendente = false; // saiu e o banco ainda nao sabe
  bool enviado = false;       // o banco ja sabe desta presenca (e deste nome)
  unsigned long vistoMs = 0, enviadoMs = 0;
};
Chaveiro chaveiros[MAX_CHAVEIROS];

struct Leitura {
  bool valida = false;
  float temperatura = NAN, umidade = NAN;
  int luminosidade = -1;                // -1 = sensor nao ligado
  int somMinimo = 4095, somMaximo = -1; // microfone desde o ultimo envio
} leitura;
unsigned long ultimaTemperaturaMs = 0, ultimoEnvioSensoresMs = 0;

WebServer servidor(80);
DHT dht(PINO_DHT, DHT11);
WiFiClient clienteHttp;
WiFiClientSecure clienteHttps;
HTTPClient http; // conexao reaproveitada (keep-alive) entre as requisicoes do ciclo
bool areaRegistrada = false, ipInformado = false, estavaConectado = false;

volatile bool horaDeEnviar = false; // ligada pelo timer, tratada no loop
unsigned long esperaAteMs = 0; // millis() ate quando nao tenta o servidor (apos falha)

// Desconexoes avisadas pelo Wi-Fi (callback de outra tarefa: so enfileira)
const int MAX_DESCONEXOES = 8;
uint8_t macsDesconectados[MAX_DESCONEXOES][6];
volatile uint8_t desconexoesEscritas = 0;
uint8_t desconexoesLidas = 0;
portMUX_TYPE trava = portMUX_INITIALIZER_UNLOCKED;

bool ativo(uint8_t s) { return sensores & s; }
bool backendConfigurado() { return redeSta.length() && urlBackend.length() && urlBackend.indexOf("SEU_TAILNET") < 0; }

// ---- CONFIGURACAO ----
uint32_t calcularSoma(const ConfigSetor& c) {
  const uint8_t* b = reinterpret_cast<const uint8_t*>(&c);
  uint32_t soma = 2166136261u;
  for (size_t i = 0; i < offsetof(ConfigSetor, soma); i++) soma = (soma ^ b[i]) * 16777619u;
  return soma;
}

bool soDigitos(const String& t, size_t n) {
  if (t.length() != n) return false;
  for (char c : t) if (!isdigit(static_cast<unsigned char>(c))) return false;
  return true;
}

String ouPadrao(char* valor, size_t tamanho, const char* padrao) {
  valor[tamanho - 1] = '\0'; // termina a string mesmo com lixo na flash
  return String(valor[0] ? valor : padrao);
}

void carregarConfiguracao() {
  ConfigSetor c;
  const esp_partition_t* p = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_SPIFFS, nullptr);
  const bool salva = p && esp_partition_read(p, 0, &c, sizeof(c)) == ESP_OK && c.magico == MAGICO_CONFIG &&
                     c.soma == calcularSoma(c);
  if (!salva) memset(&c, 0, sizeof(c));
  Serial.printf("[CONFIG] %s\n", salva ? "Configuracao salva" : "Sem configuracao, usando os padroes");

  const String local = ouPadrao(c.local, sizeof(c.local), ""), numero = ouPadrao(c.numero, sizeof(c.numero), "");
  codigoLocal = soDigitos(local, 6) ? local : PADRAO_LOCAL;
  espId = codigoLocal + "02" + (soDigitos(numero, 2) ? numero : String(PADRAO_NUMERO));
  redeSta = ouPadrao(c.rede, sizeof(c.rede), WIFI_SSID);
  senhaSta = ouPadrao(c.senha, sizeof(c.senha), WIFI_SENHA);
  urlBackend = ouPadrao(c.url, sizeof(c.url), URL_BACKEND);
  while (urlBackend.endsWith("/")) urlBackend.remove(urlBackend.length() - 1);
  redeChaveiros = ouPadrao(c.redeChaveiros, sizeof(c.redeChaveiros), PADRAO_REDE_CHAVEIROS);
  senhaChaveiros = ouPadrao(c.senhaChaveiros, sizeof(c.senhaChaveiros), PADRAO_SENHA_CHAVEIROS);
  chaveDispositivo = ouPadrao(c.chave, sizeof(c.chave), PADRAO_CHAVE_DISPOSITIVO);

  if (c.sensores & SENSORES_POR_BITS) sensores = c.sensores & 0x7f;
  else sensores = c.sensores == 2 ? 0 : PADRAO_SENSORES;
  if (ativo(SENSOR_DHT11)) sensores &= ~SENSOR_TERMISTOR; // mesmo pino: DHT11 tem prioridade
  if (!ativo(SENSOR_TERMISTOR)) sensores &= ~SENSOR_NTC_1K;
  rssiMinimo = (c.rssiMinimo >= 30 && c.rssiMinimo <= 100) ? -static_cast<int>(c.rssiMinimo) : 0;
  potencia = c.potencia <= 3 ? c.potencia : 0;
}

String nomesSensores() {
  const char* nomes[] = {"LDR", "microfone", "DHT11", "termistor", "buzzer", "resistor 1k", "alto-falante"};
  String t;
  for (int i = 0; i < 7; i++) if (ativo(1 << i)) t += (t.length() ? ", " : "") + String(nomes[i]);
  return t.length() ? t : "nenhum";
}

// ---- CHAVEIROS ----
void eventoWifi(WiFiEvent_t evento, WiFiEventInfo_t info) {
  if (evento != ARDUINO_EVENT_WIFI_AP_STADISCONNECTED) return;
  portENTER_CRITICAL(&trava);
  memcpy(macsDesconectados[desconexoesEscritas % MAX_DESCONEXOES], info.wifi_ap_stadisconnected.mac, 6);
  desconexoesEscritas = desconexoesEscritas + 1;
  portEXIT_CRITICAL(&trava);
}

// MAC do cliente da rede dos chaveiros que tem este IP
bool macDoIp(IPAddress ip, uint8_t mac[6]) {
  wifi_sta_list_t estacoes;
  wifi_sta_mac_ip_list_t lista;
  if (esp_wifi_ap_get_sta_list(&estacoes) != ESP_OK || esp_wifi_ap_get_sta_list_with_ip(&estacoes, &lista) != ESP_OK)
    return false;
  for (int i = 0; i < lista.num; i++) {
    if (lista.sta[i].ip.addr == static_cast<uint32_t>(ip)) { memcpy(mac, lista.sta[i].mac, 6); return true; }
  }
  return false;
}

Chaveiro* buscarChaveiro(const String& id) {
  for (Chaveiro& c : chaveiros) if (c.id == id) return &c;
  // Vaga livre: nunca usada, ou de um chaveiro que saiu e o banco ja sabe
  for (Chaveiro& c : chaveiros) if (c.id.length() == 0 || (!c.presente && !c.saidaPendente)) { c = Chaveiro(); c.id = id; return &c; }
  return nullptr;
}

void marcarSaida(Chaveiro& c, const char* motivo) {
  c.presente = c.temMac = false;
  c.saidaPendente = c.enviado; // so avisa o banco se ele sabia da presenca
  Serial.printf("[SAIDA] %s%s (%s) %s.\n", codigoLocal.c_str(), c.id.c_str(), c.nome.c_str(), motivo);
}

void verificarSaidas() {
  while (desconexoesLidas != desconexoesEscritas) { // Wi-Fi avisou: saida imediata
    uint8_t mac[6];
    portENTER_CRITICAL(&trava);
    memcpy(mac, macsDesconectados[desconexoesLidas % MAX_DESCONEXOES], 6);
    portEXIT_CRITICAL(&trava);
    desconexoesLidas++;
    for (Chaveiro& c : chaveiros) if (c.presente && c.temMac && !memcmp(c.mac, mac, 6)) marcarSaida(c, "desconectou do Wi-Fi");
  }
  for (Chaveiro& c : chaveiros) { // sem aviso (ex.: bateria acabou longe): saida por tempo
    if (c.presente && millis() - c.vistoMs >= PRESENCA_EXPIRA_MS) marcarSaida(c, "parou de responder");
  }
}

void receberPresenca() {
  const String id = servidor.arg("id"), nome = servidor.arg("nome");
  const int rssi = servidor.arg("rssi").toInt();
  if (servidor.header("X-Device-Key") != chaveDispositivo) return servidor.send(401, "text/plain", "Chave incorreta.");
  if (!soDigitos(id, 4) || rssi < -120 || rssi > -1 || nome.length() > 32)
    return servidor.send(400, "text/plain", "Informe id com 4 digitos (TTNN) e RSSI de -120 a -1.");
  Chaveiro* c = buscarChaveiro(id);
  if (!c) return servidor.send(503, "text/plain", "Sem vaga para mais chaveiros.");
  // Sinal fraco: provavelmente outro andar. Quem ja esta aqui tem MARGEM_RSSI_DB de folga.
  if (rssiMinimo && rssi < rssiMinimo - (c->presente ? MARGEM_RSSI_DB : 0))
    return servidor.send(200, "text/plain", "Sinal abaixo do limite; presenca ignorada.");
  if (!c->presente) {
    Serial.printf("[ENTRADA] %s%s (%s), RSSI %d dBm\n", codigoLocal.c_str(), id.c_str(), nome.c_str(), rssi);
    c->enviado = c->saidaPendente = false;
  }
  if (c->nome != nome) c->enviado = false; // nome novo vai no proximo ciclo
  c->presente = true;
  c->nome = nome;
  c->rssi = rssi;
  c->vistoMs = millis();
  c->temMac = macDoIp(servidor.client().remoteIP(), c->mac);
  servidor.send(200, "text/plain", "Presenca atualizada.");
}

// ---- SENSORES (lidos no loop, enviados no ciclo) ----
float lerTermistor() { // divisor + equacao Beta; NAN se aberto ou em curto
  uint32_t soma = 0;
  for (int i = 0; i < NTC_AMOSTRAS; i++) soma += analogReadMilliVolts(PINO_DHT);
  const float mv = soma / static_cast<float>(NTC_AMOSTRAS);
  const bool r1k = ativo(SENSOR_NTC_1K); // 1 kOhm: escala de 0 dB, ate ~0,95 V (0 a 60 C)
  if (mv < 30.0f || mv > (r1k ? NTC_MAX_MV_0DB : NTC_VCC_MV - 30.0f)) return NAN;
  const float r = (r1k ? 1000.0f : 10000.0f) * (NTC_VCC_MV - mv) / mv;
  const float c = 1.0f / (1.0f / 298.15f + logf(r / NTC_R0) / NTC_BETA) - 273.15f;
  return (c > -20.0f && c < 80.0f) ? c : NAN;
}

void lerSensores() {
  if (!ativo(SENSORES_LEITURA)) return;
  if (ativo(SENSOR_MICROFONE)) {
    const int v = analogRead(PINO_MICROFONE);
    leitura.somMinimo = min(leitura.somMinimo, v);
    leitura.somMaximo = max(leitura.somMaximo, v);
  }
  if (ativo(SENSOR_LDR)) leitura.luminosidade = analogRead(PINO_LDR);
  if (ativo(SENSOR_DHT11 | SENSOR_TERMISTOR) &&
      (ultimaTemperaturaMs == 0 || millis() - ultimaTemperaturaMs >= INTERVALO_TEMPERATURA_MS)) {
    ultimaTemperaturaMs = millis();
    if (ativo(SENSOR_DHT11)) {
      leitura.temperatura = dht.readTemperature();
      leitura.umidade = dht.readHumidity();
    } else {
      leitura.temperatura = lerTermistor(); // termistor nao mede umidade
    }
  }
  leitura.valida = true;
}

int somAtual() { return leitura.somMaximo < 0 ? -1 : leitura.somMaximo - leitura.somMinimo; }

// ---- BUZZER E AVISOS ----
bool buzzerPronto = false, buzzerTocando = false;
int bipsRestantes = 0; // meios-ciclos: liga, desliga, liga...
unsigned long proximoBipMs = 0;

void buzzer(bool ligar) {
  buzzerTocando = ligar;
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcWriteTone(PINO_BUZZER, ligar ? 2000 : 0);
#else
  ledcWriteTone(0, ligar ? 2000 : 0);
#endif
}

void iniciarBuzzer() {
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  buzzerPronto = ledcAttach(PINO_BUZZER, 2000, 8);
#else
  buzzerPronto = ledcSetup(0, 2000, 8) > 0;
  if (buzzerPronto) ledcAttachPin(PINO_BUZZER, 0);
#endif
  if (buzzerPronto) buzzer(false);
  else Serial.println("[BUZZER] Falha ao configurar o PWM do GPIO25.");
}

void atualizarBuzzer() { // sem delay: alterna liga/desliga a cada DURACAO_BIP_MS
  if (!buzzerPronto || bipsRestantes == 0 || millis() < proximoBipMs) return;
  buzzer(--bipsRestantes > 0 && !buzzerTocando);
  proximoBipMs = millis() + DURACAO_BIP_MS;
}

void tratarAviso(const String& texto) { // ponto para outros avisos (LED, display...)
  Serial.printf("[AVISO] Servidor: %s\n", texto.c_str());
  if (ativo(SENSOR_BUZZER) && buzzerPronto) { bipsRestantes = BIPS_AVISO * 2; proximoBipMs = millis(); }
}

// ---- ALTO-FALANTE (DAC2, GPIO26) ----
// A interrupcao do timer so copia a proxima amostra para o registrador do DAC
// (dac_ll_update_output_value e inline, seguro em ISR); o loop libera o buffer.
hw_timer_t* timerAudio = nullptr;
uint8_t* audioDados = nullptr;
volatile size_t audioTamanho = 0, audioPosicao = 0;
volatile bool audioTocando = false;

void IRAM_ATTR aoAmostraAudio() {
  if (!audioTocando) return;
  if (audioPosicao < audioTamanho) {
    dac_ll_update_output_value(DAC_CHAN_1, audioDados[audioPosicao++]);
  } else {
    dac_ll_update_output_value(DAC_CHAN_1, 128); // volta ao meio: sem estalo
    audioTocando = false;
  }
}

void iniciarAltoFalante() {
  dacWrite(PINO_ALTOFALANTE, 128); // liga o DAC2 no meio da escala (1,65 V)
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  timerAudio = timerBegin(1000000); // 1 MHz: periodo em microssegundos
  if (timerAudio) { timerAttachInterrupt(timerAudio, &aoAmostraAudio); timerStop(timerAudio); }
#else
  timerAudio = timerBegin(1, 80, true);
  if (timerAudio) timerAttachInterrupt(timerAudio, &aoAmostraAudio, true);
#endif
  if (!timerAudio) Serial.println("[AUDIO] Falha ao criar o timer do alto-falante.");
}

void pararAudio() {
  if (!timerAudio) return;
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  timerStop(timerAudio);
#else
  timerAlarmDisable(timerAudio);
#endif
  audioTocando = false;
  dac_ll_update_output_value(DAC_CHAN_1, 128);
  free(audioDados);
  audioDados = nullptr;
  audioTamanho = audioPosicao = 0;
}

void tocarAudio(uint8_t* dados, size_t tamanho, uint32_t taxa) {
  audioDados = dados;
  audioTamanho = tamanho;
  audioPosicao = 0;
  audioTocando = true;
  const uint64_t periodo = 1000000ULL / taxa;
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  timerWrite(timerAudio, 0);
  timerAlarm(timerAudio, periodo, true, 0);
  timerStart(timerAudio);
#else
  timerWrite(timerAudio, 0);
  timerAlarmWrite(timerAudio, periodo, true);
  timerAlarmEnable(timerAudio);
#endif
  Serial.printf("[AUDIO] Tocando %.1f s (%u bytes, %u Hz).\n", tamanho / static_cast<float>(taxa),
                static_cast<unsigned>(tamanho), static_cast<unsigned>(taxa));
}

void atualizarAudio() { // terminou de tocar: para o timer e libera a RAM
  if (audioDados && !audioTocando) { pararAudio(); Serial.println("[AUDIO] Fim."); }
}

// Le o corpo binario da resposta (o audio) em partes, atendendo os chaveiros
// entre uma parte e outra. false = a conexao ficou com sobra e deve ser fechada.
bool receberAudio() {
  const int tamanho = http.getSize(); // -1 = sem Content-Length
  const long taxaInformada = http.header("X-Taxa-Amostragem").toInt();
  const uint32_t taxa = (taxaInformada >= 4000 && taxaInformada <= 22050) ? taxaInformada : AUDIO_TAXA_PADRAO;
  if (audioDados) pararAudio(); // audio novo substitui o que estiver tocando
  const size_t livre = heap_caps_get_largest_free_block(MALLOC_CAP_8BIT);
  size_t capacidade = tamanho > 0 ? min(static_cast<size_t>(tamanho), AUDIO_MAX_BYTES) : AUDIO_MAX_BYTES;
  if (livre < AUDIO_RESERVA_RAM + 4000) capacidade = 0;
  else capacidade = min(capacidade, livre - AUDIO_RESERVA_RAM);
  uint8_t* dados = capacidade ? static_cast<uint8_t*>(malloc(capacidade)) : nullptr;
  if (!dados) {
    Serial.printf("[AUDIO] Sem RAM para o audio (%u bytes livres em um bloco).\n", static_cast<unsigned>(livre));
    return false;
  }
  WiFiClient* stream = http.getStreamPtr();
  size_t lidos = 0;
  unsigned long ultimoDado = millis();
  while (lidos < capacidade && stream && (stream->connected() || stream->available()) &&
         millis() - ultimoDado < TIMEOUT_BACKEND_MS) {
    const int disponivel = stream->available();
    if (disponivel > 0) {
      lidos += stream->read(dados + lidos, min(static_cast<size_t>(disponivel), capacidade - lidos));
      ultimoDado = millis();
    } else {
      servidor.handleClient();
      delay(1);
    }
  }
  const bool completo = tamanho > 0 && lidos == static_cast<size_t>(tamanho);
  if (!completo)
    Serial.printf("[AUDIO] %s: recebeu %u de %d bytes.\n", lidos == capacidade ? "Pouca RAM" : "Download incompleto",
                  static_cast<unsigned>(lidos), tamanho);
  if (lidos >= 800) tocarAudio(dados, lidos, taxa);
  else free(dados);
  return completo;
}

// ---- ENVIO AO SERVIDOR (um ciclo a cada tick do timer) ----
void aoTimer(void*) { horaDeEnviar = true; } // roda na tarefa do esp_timer: so marca

// GET (corpo nullptr) ou POST JSON. Devolve o codigo HTTP (< 0 = sem conexao).
int requisicao(const String& caminho, const String* corpo, String* resposta = nullptr) {
  servidor.handleClient(); // atende os chaveiros entre uma requisicao e outra
  if (millis() < esperaAteMs) return -1; // servidor falhou ha pouco: espera
  const bool https = urlBackend.startsWith("https://");
  if (!(https ? http.begin(clienteHttps, urlBackend + caminho) : http.begin(clienteHttp, urlBackend + caminho))) return -1;
  if (corpo) http.addHeader("Content-Type", "application/json");
  const int codigo = corpo ? http.POST(*corpo) : http.GET();
  bool fecharConexao = codigo < 0;
  if (codigo == 200 && !corpo && http.header("Content-Type").startsWith("application/octet-stream")) {
    fecharConexao = !receberAudio(); // sobra no socket: nao da para reaproveitar
  } else if (codigo > 0 && codigo != 204) { // le o corpo para a conexao reaproveitada ficar limpa; 204 nao tem corpo
    const String texto = http.getString();
    if (resposta) *resposta = texto;
    if (codigo >= 400 && codigo != 409) Serial.printf("[BACKEND] %s -> HTTP %d: %s\n", caminho.c_str(), codigo, texto.c_str());
  } else if (codigo < 0) {
    Serial.printf("[BACKEND] %s -> %s\n", caminho.c_str(), HTTPClient::errorToString(codigo).c_str());
  }
  http.end(); // com setReuse(true) a conexao fica aberta para a proxima
  if (fecharConexao) https ? clienteHttps.stop() : clienteHttp.stop();
  if (codigo < 0 || codigo >= 500) {
    esperaAteMs = millis() + ESPERA_APOS_FALHA_MS; // nao insiste por ESPERA_APOS_FALHA_MS
  }
  return codigo;
}

// true = servidor respondeu (2xx-4xx). Senao o resto do ciclo fica para o proximo tick.
bool postar(const String& caminho, const String& corpo, bool* aceito = nullptr) {
  const int codigo = requisicao(caminho, &corpo);
  if (aceito) *aceito = codigo >= 200 && codigo < 500; // 4xx: recusado, reenviar nao adianta
  return codigo > 0 && codigo < 500;
}

String textoJson(const String& t) { // o nome do usuario pode ter aspas
  String r = "\"";
  for (char c : t) {
    if (c == '"' || c == '\\') r += '\\';
    if (static_cast<unsigned char>(c) >= 0x20) r += c;
  }
  return r + "\"";
}
String numeroJson(float v) { return isnan(v) ? "null" : String(v, 1); }
String inteiroJson(int v) { return v < 0 ? "null" : String(v); }
String evento(const char* tipo, const char* mensagem, const String& detalhes) {
  return "{\"tipo\":\"" + String(tipo) + "\",\"setor\":\"" + codigoLocal + "\",\"mensagem\":\"" + mensagem +
         "\",\"detalhes\":{\"esp32\":\"" + espId + "\"," + detalhes + "}}";
}

bool enviarChaveiros() {
  for (Chaveiro& c : chaveiros) {
    const String base = "{\"codigo\":\"" + codigoLocal + c.id + "\",\"esp32\":\"" + espId + "\"";
    if (c.saidaPendente) { // saidas primeiro, para a interface atualizar logo
      if (!postar("/api/saida", base + "}")) return false;
      c.saidaPendente = c.enviado = false;
      Serial.printf("[BACKEND] Saida de %s%s enviada.\n", codigoLocal.c_str(), c.id.c_str());
    } else if (c.presente && (!c.enviado || millis() - c.enviadoMs >= REENVIO_PRESENCA_MS)) {
      String j = base + ",\"rssi\":" + String(c.rssi);
      if (c.nome.length()) j += ",\"nome\":" + textoJson(c.nome);
      if (!postar("/api/localizacao", j + "}")) return false;
      c.enviado = true;
      c.enviadoMs = millis();
    }
  }
  return true;
}

bool enviarSensores() {
  if (!ativo(SENSORES_LEITURA) || !leitura.valida) return true;
  if (ultimoEnvioSensoresMs && millis() - ultimoEnvioSensoresMs < INTERVALO_SENSORES_MS - 100) return true;
  const String detalhes = "\"temperatura_c\":" + numeroJson(leitura.temperatura) + ",\"umidade_percentual\":" +
                          numeroJson(leitura.umidade) + ",\"luminosidade_adc\":" + inteiroJson(leitura.luminosidade) +
                          ",\"som_variacao\":" + inteiroJson(somAtual());
  if (!postar("/api/eventos", evento("leitura_setor", "Leitura dos sensores do setor.", detalhes))) return false;
  Serial.printf("[SENSORES] %s\n", detalhes.c_str());
  ultimoEnvioSensoresMs = millis();
  leitura.somMinimo = 4095; // nova janela do microfone
  leitura.somMaximo = -1;
  return true;
}

// Fila de avisos (GET /api/avisos/<id>): 200 = texto ou audio (application/octet-stream,
// tocado ja em requisicao), 204 = nada. Funciona em qualquer rede.
bool buscarAviso() {
  if (!ativo(SENSOR_BUZZER | SENSOR_ALTOFALANTE)) return true;
  String texto;
  const int codigo = requisicao("/api/avisos/" + espId, nullptr, &texto);
  if (codigo == 200 && texto.length()) tratarAviso(texto.substring(0, 200));
  return codigo > 0 && codigo < 500;
}

void enviarCiclo() {
  if (!backendConfigurado() || WiFi.status() != WL_CONNECTED) return;
  if (!areaRegistrada) { // 409 = ja cadastrada, tambem serve
    if (!postar("/api/setores", "{\"codigo\":\"" + codigoLocal + "\",\"esp32\":\"" + espId + "\"}", &areaRegistrada)) return;
  }
  if (!ipInformado) { // o painel mostra o IP e os nomes dos sensores
    const String detalhes = "\"ip\":\"" + WiFi.localIP().toString() + "\",\"sensores\":\"" + nomesSensores() + "\"";
    if (!postar("/api/eventos", evento("esp32_online", "ESP32 conectado.", detalhes), &ipInformado)) return;
  }
  (void)(enviarChaveiros() && enviarSensores() && buscarAviso());
}

// ---- SETUP E LOOP ----
void setup() {
  Serial.begin(115200);
  delay(500);
  carregarConfiguracao();
  Serial.printf("\n=== ESP32 de setor AquiIoT %s ===\nRede: %s | Backend: %s | Sensores: %s | RSSI minimo: %d\n",
                espId.c_str(), redeSta.c_str(), urlBackend.c_str(), nomesSensores().c_str(), rssiMinimo);
  if (!backendConfigurado()) Serial.println("[CONFIG] Sem rede ou servidor: nada sera enviado ao banco.");

  analogReadResolution(12);
  if (ativo(SENSOR_DHT11)) dht.begin();
  if (ativo(SENSOR_TERMISTOR)) analogSetPinAttenuation(PINO_DHT, ativo(SENSOR_NTC_1K) ? ADC_0db : ADC_11db);
  if (ativo(SENSOR_BUZZER)) iniciarBuzzer();
  if (ativo(SENSOR_ALTOFALANTE)) iniciarAltoFalante();

  // Rede dos chaveiros + rede do roteador. O radio e um so: a potencia vale para as duas.
  WiFi.onEvent(eventoWifi);
  WiFi.mode(backendConfigurado() ? WIFI_AP_STA : WIFI_AP);
  if (!WiFi.softAP(redeChaveiros.c_str(), senhaChaveiros.c_str(), 1, true, MAX_CLIENTES_WIFI))
    Serial.println("[AP] Falha ao criar a rede dos chaveiros (senha de 8 a 63 caracteres).");
  WiFi.setTxPower(POTENCIAS[potencia]);
  if (backendConfigurado()) {
    WiFi.setAutoReconnect(true);
    WiFi.begin(redeSta.c_str(), senhaSta.c_str());
  }

  clienteHttps.setInsecure(); // nao confere o certificado; para validar use setCACert()
  http.setReuse(true);
  http.setConnectTimeout(TIMEOUT_BACKEND_MS);
  http.setTimeout(TIMEOUT_BACKEND_MS);
  const char* cabecalhosResposta[] = {"Content-Type", "X-Taxa-Amostragem"};
  http.collectHeaders(cabecalhosResposta, 2); // o audio vem como application/octet-stream

  const char* cabecalhos[] = {"X-Device-Key"};
  servidor.collectHeaders(cabecalhos, 1);
  servidor.on("/presenca", HTTP_POST, receberPresenca);
  servidor.begin();

  esp_timer_create_args_t args = {};
  args.callback = &aoTimer;
  args.name = "envio";
  esp_timer_handle_t timer;
  if (esp_timer_create(&args, &timer) != ESP_OK || esp_timer_start_periodic(timer, INTERVALO_ENVIO_MS * 1000) != ESP_OK)
    Serial.println("[TIMER] Falha ao criar o timer de envio.");
}

void loop() {
  servidor.handleClient(); // chaveiros (POST /presenca)
  verificarSaidas();
  lerSensores();
  atualizarBuzzer();
  atualizarAudio();

  const bool conectado = WiFi.status() == WL_CONNECTED;
  if (conectado != estavaConectado) {
    estavaConectado = conectado;
    if (conectado) ipInformado = false; // o IP pode ter mudado
    Serial.printf("[WIFI] %s %s, IP %s\n", conectado ? "Conectado a" : "Perdeu", redeSta.c_str(),
                  WiFi.localIP().toString().c_str());
  }

  if (horaDeEnviar) {
    horaDeEnviar = false; // tick que chegar durante o envio gera o proximo ciclo
    enviarCiclo();
  }
  delay(2);
}
