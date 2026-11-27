// ESP32 de setor do AquiIoT, configuravel pela interface web
// Mesmo fluxo do esp32_teste_local.ino, mas a identificacao e as redes ficam
// salvas na flash e sao gravadas pelo botao "Adicionar setor" da interface,
// junto com o firmware. Campo vazio usa o padrao deste .bin (PADRAO_*):
//   - aba Basica: so a area (PPSSAA), o numero do ESP32 (NN) e os sensores;
//   - sensores: a interface marca quais estao ligados (LDR, microfone, DHT11
//     ou termistor, buzzer); as ligacoes sao fixas e o firmware so ativa os
//     marcados. O mesmo .bin serve para qualquer combinacao.
//   - aba Avancada: tudo o que for preenchido.
//
// Usa o Wi-Fi em dois modos ao mesmo tempo:
// - cria a rede invisivel dos chaveiros (padrao AquiIoT_Setor_01, IP
//   192.168.4.1) e recebe POST /presenca;
// - conecta na rede com acesso ao backend e envia no padrao PPSSAATTNN.
// O radio e um so: a rede dos chaveiros passa a usar o canal da outra rede.
//
// O loop repete, sem bloquear:
//   1. atende os chaveiros e o servidor (HTTP);
//   2. confere quem continua conectado: um chaveiro sai quando o Wi-Fi avisa
//      que ele desconectou ou quando fica PRESENCA_EXPIRA_MS sem mandar nada;
//   3. le os sensores;
//   4. envia ao banco uma coisa por vez: saidas, presencas, sensores.
// Avisos do servidor chegam em POST /aviso (interrupcao por software): o
// handler so guarda o aviso e o loop chama tratarAviso() na volta seguinte.
#include <WiFi.h>
#include <WebServer.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include <DHT.h>
#include <esp_arduino_version.h>
#include <esp_partition.h>
#include <esp_wifi.h>
#include <esp_wifi_ap_get_sta_list.h>

// Rede com internet e backend padrao vem de segredos.h (fora do Git)
#if __has_include("segredos.h")
#include "segredos.h"
#else
const char* WIFI_SSID = "";
const char* WIFI_SENHA = "";
const char* URL_BACKEND = "";
#endif

// Configuracao pre-determinada (aba Basica)
const char* PADRAO_LOCAL = "010302"; // PPSSAA: 01 hospital, 03 enfermaria, 02 ala B
const char* PADRAO_NUMERO = "01";    // NN do ESP32 na area
const char* PADRAO_REDE_CHAVEIROS = "AquiIoT_Setor_01"; // = PADRAO_REDE do chaveiro
const char* PADRAO_SENHA_CHAVEIROS = "12345678";
const char* PADRAO_CHAVE_DISPOSITIVO = "MUDE_ESTA_CHAVE_DOS_CHAVEIROS";
const char* PADRAO_CHAVE_SERVIDOR = "MUDE_ESTA_CHAVE_DO_SERVIDOR";
// Sensores (bits do campo "sensores" da configuracao). Ligacoes fixas:
//   LDR       GPIO34 (3V3 - LDR - GPIO34 - 10k - GND)
//   Microfone GPIO35 (AO do modulo, VCC em 3V3)
//   DHT11     GPIO32 (DATA)                       } mesmo pino: use um ou outro
//   Termistor GPIO32 (3V3 - NTC - GPIO32 - 10k - GND) }  (ou 1k, com SENSOR_NTC_1K)
//   Buzzer    GPIO25 (1k em serie, buzzer passivo) toca nos avisos do servidor
const uint8_t SENSOR_LDR = 0x01;
const uint8_t SENSOR_MICROFONE = 0x02;
const uint8_t SENSOR_DHT11 = 0x04;
const uint8_t SENSOR_TERMISTOR = 0x08;
const uint8_t SENSOR_BUZZER = 0x10;
const uint8_t SENSOR_NTC_1K = 0x20; // termistor com resistor fixo de 1 kOhm (escala 0 dB do ADC)
const uint8_t SENSORES_POR_BITS = 0x80; // campo com bits (senao: 0 padrao, 1 ligados, 2 desligados)
const uint8_t PADRAO_SENSORES = SENSOR_LDR | SENSOR_MICROFONE | SENSOR_DHT11;

const bool REDE_INVISIVEL = true; // a rede dos chaveiros nao aparece na lista
const int MAX_CLIENTES_WIFI = 4;

// Configuracao salva no inicio da particao "spiffs" (0x290000 no esquema
// padrao de 4 MB), que este firmware nao usa como sistema de arquivos.
const uint32_t MAGICO_CONFIG = 0x31534941; // "AIS1"
struct ConfigSetor {
  uint32_t magico;
  char local[7];          // PPSSAA
  char numero[3];         // NN do ESP32; o ID fica PPSSAA + 02 + NN
  char rede[33];          // rede com acesso ao backend
  char senha[65];
  char url[129];          // backend, sem barra no final
  char redeChaveiros[33];
  char senhaChaveiros[65];
  char chave[65];         // X-Device-Key dos chaveiros
  char chaveServidor[65]; // X-API-Key de POST /aviso
  uint8_t sensores;       // 0x80 | bits SENSOR_*; antigo: 0 = padrao, 1 = ligados, 2 = desligados
  uint8_t rssiMinimo;     // 0 = sem limite; N = ignora chaveiros com RSSI abaixo de -N dBm
  uint8_t potencia;       // 0 = maxima, 1 = media, 2 = baixa, 3 = minima (bytes que eram sobra)
  uint32_t soma;
};
// A interface web monta este bloco byte a byte (servidor/front/src/services/serial.js)
static_assert(offsetof(ConfigSetor, soma) == 472 && sizeof(ConfigSetor) == 476,
              "layout da ConfigSetor mudou");
ConfigSetor config;
bool configSalva = false;

// Valores efetivos (salvos ou padrao)
String codigoLocal, espId, redeSta, senhaSta, urlBackend, redeChaveiros, senhaChaveiros,
    chaveDispositivo, chaveServidor;
uint8_t sensoresAtivos = PADRAO_SENSORES;
bool sensoresLigados = true; // algum sensor de leitura ativo
int rssiMinimo = 0;           // dBm (negativo); 0 = sem limite
uint8_t nivelPotencia = 0;

// Alcance da rede dos chaveiros. O radio e um so: a potencia vale tambem para a
// conexao com o roteador. Para nao "piscar" na borda, quem ja esta presente so
// sai quando fica MARGEM_RSSI_DB abaixo do limite.
const int MARGEM_RSSI_DB = 5;
const wifi_power_t POTENCIAS[] = {WIFI_POWER_19_5dBm, WIFI_POWER_11dBm, WIFI_POWER_5dBm, WIFI_POWER_2dBm};
const char* NOMES_POTENCIA[] = {"maxima (19,5 dBm)", "media (11 dBm)", "baixa (5 dBm)", "minima (2 dBm)"};

const int PINO_LDR = 34;       // ADC1 / divisor de tensao
const int PINO_MICROFONE = 35; // ADC1 / AO do modulo de microfone
const int PINO_DHT = 32;       // dados do DHT11 ou meio do divisor do termistor
const int PINO_BUZZER = 25;
// Termistor NTC 10 kOhm (B = 3950) entre 3V3 e GPIO32, resistor fixo de 10 kOhm ate o GND
const float NTC_R0 = 10000.0f;     // resistencia do NTC a 25 C
const float NTC_BETA = 3950.0f;    // coeficiente B do datasheet
const float NTC_R_FIXO = 10000.0f; // resistor fixo do divisor (padrao)
const float NTC_R_FIXO_1K = 1000.0f; // opcao SENSOR_NTC_1K
const float NTC_MAX_MV_0DB = 950.0f; // limite util do ADC com atenuacao de 0 dB
const float NTC_VCC_MV = 3300.0f;
const int NTC_AMOSTRAS = 16;
const unsigned long DURACAO_BIP_MS = 300;
const int BIPS_AVISO = 3;
const unsigned long INTERVALO_SENSORES_MS = 5000;
const unsigned long INTERVALO_ENVIO_SENSORES_MS = 30000;
const unsigned long JANELA_MIC_MS = 25;

// O chaveiro manda presenca a cada 5 s; 3 envios perdidos = saiu
const unsigned long PRESENCA_EXPIRA_MS = 15000;
const unsigned long INTERVALO_ENVIO_MS = 10000; // por chaveiro; backend marca offline apos 120 s
const unsigned long ESPERA_APOS_FALHA_MS = 5000;
const uint16_t TIMEOUT_BACKEND_MS = 5000; // HTTPS: o handshake TLS leva 1-2 s
const int MAX_CHAVEIROS = 8;

struct Chaveiro {
  String id;
  String nome; // nome do usuario gravado no chaveiro (opcional)
  int rssi = 0;
  uint8_t mac[6] = {0};
  bool temMac = false;
  bool presente = false;
  bool saidaPendente = false; // saiu e o banco ainda nao sabe
  unsigned long vistoMs = 0;
  unsigned long enviadoMs = 0;
  bool enviado = false;
};
Chaveiro chaveiros[MAX_CHAVEIROS];

WebServer servidor(80);
DHT dht(PINO_DHT, DHT11);
bool areaRegistrada = false;
bool ipInformado = false;
unsigned long ultimaFalhaMs = 0;
bool houveFalha = false;
bool estavaConectado = false;

// Desconexoes avisadas pelo Wi-Fi (callback de outra tarefa: so enfileira)
const int MAX_DESCONEXOES = 8;
uint8_t macsDesconectados[MAX_DESCONEXOES][6];
volatile uint8_t desconexoesEscritas = 0;
uint8_t desconexoesLidas = 0;
portMUX_TYPE travaDesconexoes = portMUX_INITIALIZER_UNLOCKED;

// Aviso do servidor: o handler HTTP preenche e o loop trata
volatile bool avisoPendente = false;
String textoAviso;
// Com buzzer, o ESP32 busca avisos no servidor (GET /api/avisos/<id>) a cada
// INTERVALO_BUSCAR_AVISO_MS: funciona em qualquer rede, ao contrario do
// POST /aviso local, que exige o servidor na mesma rede do ESP32.
const unsigned long INTERVALO_BUSCAR_AVISO_MS = 3000;
unsigned long ultimaBuscaAvisoMs = 0;

struct Leitura {
  bool valida = false;
  float temperatura = NAN;
  float umidade = NAN;
  int luminosidade = -1; // -1 = sensor nao ligado
  int som = -1;
} leitura;
unsigned long ultimaLeituraMs = 0;
unsigned long ultimoEnvioSensoresMs = 0;

// ==========================================
// CONFIGURACAO
// ==========================================
uint32_t calcularSoma(const ConfigSetor& c) {
  // FNV-1a sobre tudo menos o proprio campo soma
  const uint8_t* bytes = reinterpret_cast<const uint8_t*>(&c);
  uint32_t soma = 2166136261u;
  for (size_t i = 0; i < offsetof(ConfigSetor, soma); i++) soma = (soma ^ bytes[i]) * 16777619u;
  return soma;
}

bool soDigitos(const char* texto, size_t tamanho) {
  if (strlen(texto) != tamanho) return false;
  for (size_t i = 0; i < tamanho; i++) if (!isdigit(static_cast<unsigned char>(texto[i]))) return false;
  return true;
}

String ouPadrao(const char* valor, const char* padrao) { return String(valor[0] ? valor : padrao); }

void carregarConfiguracao() {
  memset(&config, 0, sizeof(config));
  const esp_partition_t* particao =
      esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_SPIFFS, nullptr);
  if (particao && esp_partition_read(particao, 0, &config, sizeof(config)) == ESP_OK) {
    configSalva = config.magico == MAGICO_CONFIG && config.soma == calcularSoma(config);
    Serial.printf("[CONFIG] Particao de configuracao em 0x%06x: %s\n", particao->address,
                  configSalva ? "configuracao salva" : "vazia, usando os padroes");
  } else {
    Serial.println("[CONFIG] Particao de configuracao nao encontrada, usando os padroes.");
  }
  if (!configSalva) memset(&config, 0, sizeof(config));
  // Strings sempre terminadas, mesmo com lixo na flash
  config.local[6] = config.numero[2] = config.rede[32] = config.senha[64] = config.url[128] = '\0';
  config.redeChaveiros[32] = config.senhaChaveiros[64] = config.chave[64] = config.chaveServidor[64] = '\0';

  codigoLocal = soDigitos(config.local, 6) ? config.local : PADRAO_LOCAL;
  espId = codigoLocal + "02" + (soDigitos(config.numero, 2) ? config.numero : PADRAO_NUMERO);
  redeSta = ouPadrao(config.rede, WIFI_SSID);
  senhaSta = ouPadrao(config.senha, WIFI_SENHA);
  urlBackend = ouPadrao(config.url, URL_BACKEND);
  while (urlBackend.endsWith("/")) urlBackend.remove(urlBackend.length() - 1);
  redeChaveiros = ouPadrao(config.redeChaveiros, PADRAO_REDE_CHAVEIROS);
  senhaChaveiros = ouPadrao(config.senhaChaveiros, PADRAO_SENHA_CHAVEIROS);
  chaveDispositivo = ouPadrao(config.chave, PADRAO_CHAVE_DISPOSITIVO);
  chaveServidor = ouPadrao(config.chaveServidor, PADRAO_CHAVE_SERVIDOR);
  if (config.sensores & SENSORES_POR_BITS) sensoresAtivos = config.sensores & 0x3f;
  else if (config.sensores == 2) sensoresAtivos = 0;
  else sensoresAtivos = PADRAO_SENSORES; // 0 (padrao) ou 1 (ligados, formato antigo)
  // DHT11 e termistor usam o mesmo pino: o DHT11 tem prioridade
  if (sensoresAtivos & SENSOR_DHT11) sensoresAtivos &= ~SENSOR_TERMISTOR;
  if (!(sensoresAtivos & SENSOR_TERMISTOR)) sensoresAtivos &= ~SENSOR_NTC_1K;
  rssiMinimo = (config.rssiMinimo >= 30 && config.rssiMinimo <= 100) ? -static_cast<int>(config.rssiMinimo) : 0;
  nivelPotencia = config.potencia <= 3 ? config.potencia : 0;
  sensoresLigados = sensoresAtivos & (SENSOR_LDR | SENSOR_MICROFONE | SENSOR_DHT11 | SENSOR_TERMISTOR);
}

bool ativo(uint8_t sensor) { return sensoresAtivos & sensor; }

String nomesSensores() {
  String t;
  const struct { uint8_t bit; const char* nome; } lista[] = {
      {SENSOR_LDR, "LDR"}, {SENSOR_MICROFONE, "microfone"}, {SENSOR_DHT11, "DHT11"},
      {SENSOR_TERMISTOR, "termistor"}, {SENSOR_NTC_1K, "resistor 1k"}, {SENSOR_BUZZER, "buzzer"}};
  for (const auto& s : lista) {
    if (!ativo(s.bit)) continue;
    if (t.length()) t += ", ";
    t += s.nome;
  }
  return t.length() ? t : "nenhum";
}

// O endereco de exemplo (SEU_TAILNET) nao e um servidor de verdade
bool backendConfigurado() {
  return redeSta.length() > 0 && urlBackend.length() > 0 && urlBackend.indexOf("SEU_TAILNET") < 0;
}

bool idValido(const String& id) {
  if (id.length() != 4) return false;
  for (char c : id) if (c < '0' || c > '9') return false;
  return true;
}

// ==========================================
// CONEXAO DOS CHAVEIROS
// ==========================================
void eventoWifi(WiFiEvent_t evento, WiFiEventInfo_t info) {
  if (evento != ARDUINO_EVENT_WIFI_AP_STADISCONNECTED) return;
  portENTER_CRITICAL(&travaDesconexoes);
  memcpy(macsDesconectados[desconexoesEscritas % MAX_DESCONEXOES], info.wifi_ap_stadisconnected.mac, 6);
  desconexoesEscritas = desconexoesEscritas + 1;
  portEXIT_CRITICAL(&travaDesconexoes);
}

// MAC do cliente da rede dos chaveiros que tem este IP
bool macDoIp(IPAddress ip, uint8_t mac[6]) {
  wifi_sta_list_t estacoes;
  wifi_sta_mac_ip_list_t lista;
  if (esp_wifi_ap_get_sta_list(&estacoes) != ESP_OK) return false;
  if (esp_wifi_ap_get_sta_list_with_ip(&estacoes, &lista) != ESP_OK) return false;
  for (int i = 0; i < lista.num; i++) {
    if (lista.sta[i].ip.addr == static_cast<uint32_t>(ip)) {
      memcpy(mac, lista.sta[i].mac, 6);
      return true;
    }
  }
  return false;
}

void marcarSaida(Chaveiro& c, const char* motivo) {
  if (!c.presente) return;
  c.presente = false;
  c.temMac = false;
  // So avisa o banco se ele chegou a saber que o chaveiro estava aqui
  c.saidaPendente = c.enviado;
  Serial.printf("[SAIDA] Chaveiro %s%s (%s) %s.\n", codigoLocal.c_str(), c.id.c_str(), c.nome.c_str(), motivo);
}

void atualizarChaveiro(const String& id, int rssi, const String& nome, IPAddress ip) {
  Chaveiro* destino = nullptr;
  for (Chaveiro& c : chaveiros) {
    if (c.id == id) { destino = &c; break; }
  }
  if (destino == nullptr) {
    // Vaga livre: nunca usada, ou de um chaveiro que saiu e o banco ja sabe
    for (Chaveiro& c : chaveiros) {
      if (c.id.length() == 0 || (!c.presente && !c.saidaPendente)) { destino = &c; break; }
    }
    if (destino == nullptr) return;
    destino->id = id;
    destino->presente = false;
  }
  if (!destino->presente) {
    Serial.printf("[ENTRADA] Chaveiro %s%s (%s), RSSI %d dBm\n", codigoLocal.c_str(), id.c_str(), nome.c_str(), rssi);
    destino->enviado = false; // avisa o banco logo
    destino->saidaPendente = false;
  }
  if (destino->nome != nome) destino->enviado = false; // envia o nome novo logo
  destino->presente = true;
  destino->nome = nome;
  destino->rssi = rssi;
  destino->vistoMs = millis();
  if (ip != IPAddress()) destino->temMac = macDoIp(ip, destino->mac);
}

void verificarConexoes() {
  // Desconexoes avisadas pelo Wi-Fi: saida imediata
  while (desconexoesLidas != desconexoesEscritas) {
    uint8_t mac[6];
    portENTER_CRITICAL(&travaDesconexoes);
    memcpy(mac, macsDesconectados[desconexoesLidas % MAX_DESCONEXOES], 6);
    portEXIT_CRITICAL(&travaDesconexoes);
    desconexoesLidas++;
    for (Chaveiro& c : chaveiros) {
      if (c.presente && c.temMac && memcmp(c.mac, mac, 6) == 0) marcarSaida(c, "desconectou do Wi-Fi");
    }
  }
  // Sem desconexao avisada (ex.: bateria acabou longe): saida por tempo
  for (Chaveiro& c : chaveiros) {
    if (c.presente && millis() - c.vistoMs >= PRESENCA_EXPIRA_MS) marcarSaida(c, "parou de responder");
  }
}

// ==========================================
// SENSORES
// ==========================================
// NTC pelo divisor, convertido pela equacao Beta; NAN se aberto ou em curto
float lerTermistor() {
  uint32_t somaMv = 0;
  for (int i = 0; i < NTC_AMOSTRAS; i++) somaMv += analogReadMilliVolts(PINO_DHT);
  const float mv = somaMv / static_cast<float>(NTC_AMOSTRAS);
  // Com 1 kOhm a tensao fica baixa (~0,3 V a 25 C): le na escala de 0 dB,
  // que vai ate ~0,95 V (cerca de 0 a 60 C)
  const bool r1k = ativo(SENSOR_NTC_1K);
  if (mv < 30.0f || mv > (r1k ? NTC_MAX_MV_0DB : NTC_VCC_MV - 30.0f)) return NAN;
  const float rNtc = (r1k ? NTC_R_FIXO_1K : NTC_R_FIXO) * (NTC_VCC_MV - mv) / mv;
  const float c = 1.0f / (1.0f / 298.15f + logf(rNtc / NTC_R0) / NTC_BETA) - 273.15f;
  return (c > -20.0f && c < 80.0f) ? c : NAN;
}

void lerSensores() {
  if (!sensoresLigados || millis() - ultimaLeituraMs < INTERVALO_SENSORES_MS) return;
  ultimaLeituraMs = millis();
  if (ativo(SENSOR_LDR)) leitura.luminosidade = analogRead(PINO_LDR);
  if (ativo(SENSOR_MICROFONE)) {
    // Som: variacao pico a pico numa janela curta
    int minimo = 4095, maximo = 0;
    const unsigned long inicio = millis();
    while (millis() - inicio < JANELA_MIC_MS) {
      const int v = analogRead(PINO_MICROFONE);
      minimo = min(minimo, v);
      maximo = max(maximo, v);
    }
    leitura.som = maximo - minimo;
  }
  if (ativo(SENSOR_DHT11)) {
    leitura.temperatura = dht.readTemperature();
    leitura.umidade = dht.readHumidity();
  } else if (ativo(SENSOR_TERMISTOR)) {
    leitura.temperatura = lerTermistor(); // o termistor nao mede umidade
  }
  leitura.valida = true;
  Serial.print("[SENSORES]");
  if (ativo(SENSOR_LDR)) Serial.printf(" LDR %d |", leitura.luminosidade);
  if (ativo(SENSOR_MICROFONE)) Serial.printf(" som %d |", leitura.som);
  if (ativo(SENSOR_DHT11 | SENSOR_TERMISTOR)) {
    Serial.print(ativo(SENSOR_DHT11) ? " DHT11 " : " termistor ");
    if (isnan(leitura.temperatura)) Serial.print("sem leitura");
    else Serial.printf("%.1f C", leitura.temperatura);
    if (ativo(SENSOR_DHT11) && !isnan(leitura.umidade)) Serial.printf(" / %.1f %%", leitura.umidade);
  }
  Serial.println();
}

// ==========================================
// BUZZER (passivo, GPIO25)
// ==========================================
bool buzzerPronto = false;
int bipsRestantes = 0;      // meios-ciclos: liga, desliga, liga...
unsigned long proximoBipMs = 0;
bool buzzerTocando = false;

void buzzerSaida(bool ligar) {
  buzzerTocando = ligar;
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcWriteTone(PINO_BUZZER, ligar ? 2000 : 0);
#else
  ledcWriteTone(0, ligar ? 2000 : 0);
#endif
}

void iniciarBuzzer() {
  pinMode(PINO_BUZZER, OUTPUT);
  digitalWrite(PINO_BUZZER, LOW);
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  buzzerPronto = ledcAttach(PINO_BUZZER, 2000, 8);
#else
  buzzerPronto = ledcSetup(0, 2000, 8) > 0;
  if (buzzerPronto) ledcAttachPin(PINO_BUZZER, 0);
#endif
  if (buzzerPronto) buzzerSaida(false);
  else Serial.println("[BUZZER] Falha ao configurar o PWM do GPIO25.");
}

void tocarAviso() {
  if (!buzzerPronto) return;
  bipsRestantes = BIPS_AVISO * 2;
  proximoBipMs = millis();
}

// Sem delay: o loop chama a cada volta e alterna liga/desliga
void atualizarBuzzer() {
  if (!buzzerPronto || bipsRestantes == 0 || millis() < proximoBipMs) return;
  buzzerSaida(!buzzerTocando);
  bipsRestantes--;
  if (bipsRestantes == 0) buzzerSaida(false);
  proximoBipMs = millis() + DURACAO_BIP_MS;
}

// ==========================================
// AVISOS DO SERVIDOR
// ==========================================
void receberAviso() {
  if (servidor.header("X-API-Key") != chaveServidor) {
    servidor.send(401, "text/plain", "Chave do servidor incorreta.");
    return;
  }
  // Aceita form (mensagem=...) ou o corpo inteiro como texto
  const String texto = servidor.hasArg("mensagem") ? servidor.arg("mensagem") : servidor.arg("plain");
  if (texto.length() == 0 || texto.length() > 200) {
    servidor.send(400, "text/plain", "Envie a mensagem do aviso (ate 200 caracteres).");
    return;
  }
  if (avisoPendente) {
    servidor.send(503, "text/plain", "Aviso anterior ainda em tratamento.");
    return;
  }
  textoAviso = texto;
  avisoPendente = true;
  servidor.send(202, "text/plain", "Aviso recebido.");
}

// Ponto para implementar os avisos (buzzer, LED, display...)
void tratarAviso(const String& texto) {
  Serial.printf("[AVISO] Servidor: %s\n", texto.c_str());
  if (ativo(SENSOR_BUZZER)) tocarAviso();
}

// ==========================================
// ENVIO AO BACKEND
// ==========================================
int postarJson(const char* caminho, const String& corpo) {
  const String url = urlBackend + caminho;
  WiFiClient clienteHttp;
  WiFiClientSecure clienteHttps;
  // setInsecure() nao confere o certificado (bom para testes); para validar,
  // troque por clienteHttps.setCACert(<raiz ISRG Root X1 em PEM>).
  clienteHttps.setInsecure();
  HTTPClient http;
  const bool https = url.startsWith("https://");
  if (!(https ? http.begin(clienteHttps, url) : http.begin(clienteHttp, url))) return -1;
  http.setConnectTimeout(TIMEOUT_BACKEND_MS);
  http.setTimeout(TIMEOUT_BACKEND_MS);
  http.addHeader("Content-Type", "application/json");
  const int codigo = http.POST(corpo);
  // 409 no cadastro da area e esperado (ja cadastrada)
  if (codigo >= 400 && codigo != 409) {
    Serial.printf("[BACKEND] %s -> HTTP %d: %s\n", caminho, codigo, http.getString().c_str());
  } else if (codigo < 0) {
    Serial.printf("[BACKEND] %s -> %s (confira a URL do backend e o firewall)\n", caminho,
                  HTTPClient::errorToString(codigo).c_str());
  }
  http.end();
  if (codigo < 0 || codigo >= 500) {
    houveFalha = true;
    ultimaFalhaMs = millis();
  }
  return codigo;
}

// GET /api/avisos/<id>: 200 = texto do aviso, 204 = nada
void buscarAviso() {
  const String url = urlBackend + "/api/avisos/" + espId;
  WiFiClient clienteHttp;
  WiFiClientSecure clienteHttps;
  clienteHttps.setInsecure();
  HTTPClient http;
  const bool https = url.startsWith("https://");
  if (!(https ? http.begin(clienteHttps, url) : http.begin(clienteHttp, url))) return;
  http.setConnectTimeout(TIMEOUT_BACKEND_MS);
  http.setTimeout(TIMEOUT_BACKEND_MS);
  const int codigo = http.GET();
  if (codigo == 200 && !avisoPendente) {
    const String texto = http.getString();
    textoAviso = texto.substring(0, 200);
    avisoPendente = true;
  } else if (codigo < 0 || codigo >= 500) {
    houveFalha = true;
    ultimaFalhaMs = millis();
  }
  http.end();
}

// Texto como string JSON (o nome do usuario pode ter aspas ou acentos)
String textoJson(const String& texto) {
  String r = "\"";
  for (unsigned int i = 0; i < texto.length(); i++) {
    const char c = texto[i];
    if (c == '"' || c == '\\') { r += '\\'; r += c; }
    else if (static_cast<unsigned char>(c) >= 0x20) r += c;
  }
  return r + "\"";
}

String numeroJson(float valor) { return isnan(valor) ? "null" : String(valor, 1); }
String inteiroJson(int valor) { return valor < 0 ? "null" : String(valor); }

// 2xx = aceito; 4xx = recusado, reenviar nao adianta
bool concluido(int codigo) { return codigo >= 200 && codigo < 500; }

bool enviarSaida() {
  for (Chaveiro& c : chaveiros) {
    if (!c.saidaPendente) continue;
    const String codigoCompleto = codigoLocal + c.id;
    const int codigo =
        postarJson("/api/saida", "{\"codigo\":\"" + codigoCompleto + "\",\"esp32\":\"" + espId + "\"}");
    if (concluido(codigo)) {
      c.saidaPendente = false;
      c.enviado = false;
      if (codigo < 300) Serial.printf("[BACKEND] Saida de %s enviada.\n", codigoCompleto.c_str());
    }
    return true;
  }
  return false;
}

bool enviarPresenca() {
  for (Chaveiro& c : chaveiros) {
    if (!c.presente) continue;
    if (c.enviado && millis() - c.enviadoMs < INTERVALO_ENVIO_MS) continue;
    const String codigoCompleto = codigoLocal + c.id;
    String j = "{\"codigo\":\"" + codigoCompleto + "\",\"esp32\":\"" + espId + "\",\"rssi\":" + String(c.rssi);
    if (c.nome.length()) j += ",\"nome\":" + textoJson(c.nome);
    j += "}";
    const int codigo = postarJson("/api/localizacao", j);
    if (concluido(codigo)) {
      c.enviado = true;
      c.enviadoMs = millis();
      if (codigo < 300) Serial.printf("[BACKEND] %s enviado (RSSI %d).\n", codigoCompleto.c_str(), c.rssi);
    }
    return true;
  }
  return false;
}

bool enviarSensores() {
  if (!leitura.valida) return false;
  if (ultimoEnvioSensoresMs != 0 && millis() - ultimoEnvioSensoresMs < INTERVALO_ENVIO_SENSORES_MS) return false;
  String j = "{\"tipo\":\"leitura_setor\",\"setor\":\"" + codigoLocal +
             "\",\"mensagem\":\"Leitura dos sensores do setor.\",\"detalhes\":{\"esp32\":\"" + espId +
             "\",\"temperatura_c\":" + numeroJson(leitura.temperatura) +
             ",\"umidade_percentual\":" + numeroJson(leitura.umidade) +
             ",\"luminosidade_adc\":" + inteiroJson(leitura.luminosidade) +
             ",\"som_variacao\":" + inteiroJson(leitura.som) + "}}";
  if (concluido(postarJson("/api/eventos", j))) ultimoEnvioSensoresMs = millis();
  return true;
}

// Uma requisicao por volta do loop, para nao travar o servidor dos chaveiros
void enviarAoBackend() {
  if (!backendConfigurado() || WiFi.status() != WL_CONNECTED) return;
  if (houveFalha && millis() - ultimaFalhaMs < ESPERA_APOS_FALHA_MS) return;
  if (!areaRegistrada) {
    const int codigo = postarJson("/api/setores", "{\"codigo\":\"" + codigoLocal + "\",\"esp32\":\"" + espId + "\"}");
    if (concluido(codigo)) {
      areaRegistrada = true; // 409: ja cadastrada, tambem serve
      Serial.printf("[BACKEND] Area %s pronta.\n", codigoLocal.c_str());
    }
    return;
  }
  if (!ipInformado) {
    // O servidor descobre aqui onde mandar os avisos (POST http://<ip>/aviso)
    String j = "{\"tipo\":\"esp32_online\",\"setor\":\"" + codigoLocal +
               "\",\"mensagem\":\"ESP32 conectado.\",\"detalhes\":{\"esp32\":\"" + espId + "\",\"ip\":\"" +
               WiFi.localIP().toString() + "\",\"sensores\":\"" + nomesSensores() + "\"}}";
    if (concluido(postarJson("/api/eventos", j))) ipInformado = true;
    return;
  }
  if (ativo(SENSOR_BUZZER) && millis() - ultimaBuscaAvisoMs >= INTERVALO_BUSCAR_AVISO_MS) {
    ultimaBuscaAvisoMs = millis();
    buscarAviso();
    return;
  }
  // Prioridade: saidas (para a interface atualizar logo), presencas, sensores
  if (enviarSaida()) return;
  if (enviarPresenca()) return;
  enviarSensores();
}

// ==========================================
// HTTP LOCAL
// ==========================================
void receberPresenca() {
  if (servidor.header("X-Device-Key") != chaveDispositivo) {
    servidor.send(401, "text/plain", "Chave do dispositivo incorreta.");
    return;
  }
  const String id = servidor.arg("id");
  const int rssi = servidor.arg("rssi").toInt();
  const String nome = servidor.arg("nome");
  if (!idValido(id) || rssi < -120 || rssi > -1 || nome.length() > 32) {
    servidor.send(400, "text/plain", "Informe id com 4 digitos (TTNN) e RSSI valido (-120 a -1).");
    return;
  }
  if (rssiMinimo != 0) {
    bool presente = false;
    for (const Chaveiro& c : chaveiros) if (c.id == id && c.presente) presente = true;
    // Fraco demais: provavelmente outro andar/sala. Nao renova a presenca;
    // se ja estava aqui, sai sozinho pelo tempo (PRESENCA_EXPIRA_MS).
    if (rssi < rssiMinimo - (presente ? MARGEM_RSSI_DB : 0)) {
      servidor.send(200, "text/plain", "Sinal abaixo do limite deste setor; presenca ignorada.");
      return;
    }
  }
  atualizarChaveiro(id, rssi, nome, servidor.client().remoteIP());
  servidor.send(200, "text/plain", "Presenca atualizada.");
}

void mostrarEstado() {
  String t = "ESP32 de setor AquiIoT " + espId + "\nBackend: " + urlBackend +
             "\nClientes na rede dos chaveiros: " + String(WiFi.softAPgetStationNum()) + "\n";
  for (const Chaveiro& c : chaveiros) {
    if (c.presente) t += codigoLocal + c.id + " RSSI " + String(c.rssi) + " " + c.nome + "\n";
  }
  if (sensoresLigados && leitura.valida) {
    t += "Sensores (" + nomesSensores() + "): LDR " + inteiroJson(leitura.luminosidade) + ", som " +
         inteiroJson(leitura.som) + ", " + numeroJson(leitura.temperatura) + " C, " +
         numeroJson(leitura.umidade) + " %\n";
  }
  servidor.send(200, "text/plain", t);
}

void setup() {
  Serial.begin(115200);
  delay(500);
  carregarConfiguracao();
  Serial.printf("\n=== ESP32 de setor AquiIoT %s ===\n", espId.c_str());
  Serial.printf("Rede: %s | Backend: %s | Sensores: %s\n", redeSta.c_str(), urlBackend.c_str(),
                nomesSensores().c_str());
  if (rssiMinimo) Serial.printf("Alcance: chaveiros com RSSI >= %d dBm\n", rssiMinimo);
  else Serial.println("Alcance: sem limite de RSSI");
  if (!backendConfigurado()) Serial.println("[CONFIG] Sem rede ou endereco do servidor (segredos.h ou aba Avancada): nada sera enviado ao banco.");

  if (sensoresLigados) analogReadResolution(12);
  if (ativo(SENSOR_DHT11)) dht.begin();
  if (ativo(SENSOR_TERMISTOR)) {
    pinMode(PINO_DHT, INPUT);
    analogSetPinAttenuation(PINO_DHT, ativo(SENSOR_NTC_1K) ? ADC_0db : ADC_11db);
  }
  if (ativo(SENSOR_BUZZER)) iniciarBuzzer();

  WiFi.onEvent(eventoWifi);
  WiFi.mode(backendConfigurado() ? WIFI_AP_STA : WIFI_AP);
  if (WiFi.softAP(redeChaveiros.c_str(), senhaChaveiros.c_str(), 1, REDE_INVISIVEL, MAX_CLIENTES_WIFI)) {
    Serial.printf("[AP] Rede %s dos chaveiros (%s) em %s\n", redeChaveiros.c_str(),
                  REDE_INVISIVEL ? "invisivel" : "visivel", WiFi.softAPIP().toString().c_str());
  } else {
    Serial.println("[AP] Falha ao criar a rede dos chaveiros (senha precisa de 8 a 63 caracteres).");
  }
  // Depois de ligar o radio (softAP); vale para as duas redes
  WiFi.setTxPower(POTENCIAS[nivelPotencia]);
  Serial.printf("[AP] Potencia do Wi-Fi: %s\n", NOMES_POTENCIA[nivelPotencia]);
  if (backendConfigurado()) {
    WiFi.setAutoReconnect(true);
    WiFi.begin(redeSta.c_str(), senhaSta.c_str());
  }

  const char* cabecalhos[] = {"X-Device-Key", "X-API-Key"};
  servidor.collectHeaders(cabecalhos, 2);
  servidor.on("/presenca", HTTP_POST, receberPresenca);
  servidor.on("/aviso", HTTP_POST, receberAviso);
  servidor.on("/", HTTP_GET, mostrarEstado);
  servidor.begin();
}

void loop() {
  servidor.handleClient();

  if (avisoPendente) {
    const String texto = textoAviso;
    avisoPendente = false;
    tratarAviso(texto);
  }

  if (WiFi.status() == WL_CONNECTED && !estavaConectado) {
    estavaConectado = true;
    ipInformado = false; // o IP pode ter mudado
    Serial.printf("[WIFI] Conectado a %s. IP: %s\n", redeSta.c_str(), WiFi.localIP().toString().c_str());
    Serial.printf("[WIFI] Rede dos chaveiros no canal %d. Avisos: POST http://%s/aviso\n", WiFi.channel(),
                  WiFi.localIP().toString().c_str());
  } else if (WiFi.status() != WL_CONNECTED && estavaConectado) {
    estavaConectado = false;
    Serial.printf("[WIFI] Conexao com %s perdida, tentando reconectar...\n", redeSta.c_str());
  }

  verificarConexoes();
  lerSensores();
  atualizarBuzzer();
  enviarAoBackend();
  delay(2);
}
