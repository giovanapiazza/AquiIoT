# ESP32 de setor configurável

Firmware do ESP32 de setor gravado pela interface, no botão **Adicionar
setor**: cria a rede invisível dos chaveiros, conecta numa rede com acesso ao
backend (HTTP ou HTTPS) e envia presenças, saídas, sensores escolhidos na gravação e o próprio IP no padrão PPSSAATTNN. Busca os avisos sonoros na fila do servidor, tratados em `tratarAviso()`.

- **Básica**: planta, setor, área e número do ESP32 em listas (do cadastro de
  `servidor/servidor/identificacao.js`) e os sensores.

## Funcionamento

Um timer (`esp_timer`) dispara a cada 2 s e só liga uma flag; o HTTP nunca
roda dentro do callback. O `loop()` atende os chaveiros (`POST /presenca`),
confere quem saiu (na hora, quando o Wi-Fi avisa que o chaveiro desconectou, ou após 15 s sem presença), lê os sensores e toca o buzzer; quando a flag está ligada,
chama `enviarCiclo()`, que manda ao servidor, nesta ordem: cadastro da área e
IP (uma vez), saídas pendentes, presenças (novas ou com nome novo na hora;
sem mudança a cada 10 s), sensores e a busca de aviso. A conexão com o
servidor é reaproveitada entre as requisições (keep-alive); se o servidor não
responder, o resto fica para o próximo ciclo. O intervalo dos sensores fica
em `INTERVALO_SENSORES_MS` (2000 = todo ciclo; use 30000 para voltar ao
antigo). O microfone guarda o pico a pico entre um envio e outro.

## Sensores

As ligações são fixas e o usuário marca na gravação quais estão ligados; o
firmware só ativa esses (o mesmo `.bin` serve para qualquer combinação).
Sensores desmarcados vão como `null` ao banco.

| Sensor | Pino | Ligação |
|---|---|---|
| LDR | GPIO34 | 3V3 → LDR → GPIO34 → 10 kΩ → GND |
| Microfone (KY-037/MAX4466) | GPIO35 | AO no GPIO35, VCC em 3V3, GND |
| DHT11 | GPIO32 | DATA no GPIO32, VCC em 3V3, GND |
| Termistor NTC 10 kΩ (B 3950) | GPIO32 | 3V3 → NTC → GPIO32 → 10 kΩ → GND (sem umidade) |
| Termistor NTC com resistor de 1 kΩ | GPIO32 | 3V3 → NTC → GPIO32 → 1 kΩ → GND; opção própria na gravação (lê de ~0 a 60 °C) |
| Buzzer passivo | GPIO25 | GPIO25 → 1 kΩ → buzzer + ; buzzer − no GND. Toca 3 bipes a cada aviso do servidor |

DHT11 e termistor usam o mesmo pino: escolha um. No campo `sensores` da
configuração vai `0x80` mais os bits `SENSOR_*` do `.ino`; os valores antigos
(0, 1 e 2) continuam aceitos. Rede, servidor, rede dos chaveiros
  e chaves ficam com o padrão do `.bin`.
- **Avançada**: tudo personalizável; campo vazio usa o padrão do `.bin`.

A configuração vai no início da partição `spiffs` (0x290000, esquema padrão de
4 MB), no mesmo envio do firmware. O layout da `struct ConfigSetor` (476 bytes)
é conferido por `static_assert` e montado igual em `servidor/front/src/services/serial.js`.
Depois de gravar, a interface já cadastra a área no banco.

## Padrões e geração do `.bin`

A rede com internet e o backend padrão vêm de `segredos.h` (copie de
`segredos.exemplo.h`; vai ao Git). O backend padrão é o **servidor**
(Raspberry Pi, `https://raspberrypi.<tailnet>.ts.net`), onde fica o banco do
AquiIoT; enquanto `URL_BACKEND` tiver `SEU_TAILNET`, o ESP32 não envia nada, a
interface recusa gravar pela aba Básica e o script de geração avisa. Depois de mudar o `.ino` ou o
`segredos.h`, rode na raiz:

```
scripts/gerar_firmwares.sh
```

O script compila este firmware e o do chaveiro e publica em `servidor/front/public/firmware/`.
Os `.bin` gerados (inclusive `servidor/front/public/firmware/setor/`, que leva
a senha da rede) vão ao Git: faça commit depois de rodar o script e use
`git pull` no servidor para recebê-los.

## Alcance da rede dos chaveiros

Para o setor não reconhecer chaveiros de outros andares, a gravação define:

- **Sinal mínimo (RSSI)**: presenças com sinal abaixo do limite são ignoradas
  (o chaveiro some depois de 15 s). Quem já está presente só sai 5 dB abaixo do
  limite, para não ficar entrando e saindo na borda. Para calibrar, veja o RSSI
  dos chaveiros na interface: dentro da sala e no andar de cima/baixo.
- **Potência do Wi-Fi**: diminui o alcance da rede invisível. O rádio é um só,
  então vale também para a conexão com o roteador; use Baixa/Mínima só com o
  roteador perto.

Os dois ficam nos bytes 470 e 471 da `ConfigSetor` (antes sobra de alinhamento);
0 nos dois mantém o comportamento antigo.

## Avisos sonoros

O botão **Tocar buzzer** da ficha da área deixa um aviso numa fila do servidor.
Cada ESP32 gravado com o buzzer marcado consulta `GET /api/avisos/<id do ESP32>`
a cada 2 s, no ciclo de envio (200 = toca 3 bipes, 204 = nada). Como é o ESP32 que abre a
conexão, funciona com cada ESP32 numa rede diferente. O antigo `POST /aviso`
local saiu do firmware (o servidor só usa a fila); o campo `chaveServidor` da
`ConfigSetor` continua no layout, sem uso.
