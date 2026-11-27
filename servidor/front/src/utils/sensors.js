// Sensores do ESP32 de cada área (esp32/setor_configuravel/). `hardware` são
// os nomes que o ESP32 informa ao conectar (esp32_online, detalhes.sensores).
export const AREA_SENSORS = [
  {
    id: 'temperatura',
    name: 'Temperatura',
    short: 'Temp.',
    unit: ' °C',
    digits: 1,
    hardware: ['DHT11', 'termistor'],
  },
  {
    id: 'umidade',
    name: 'Umidade',
    short: 'Umid.',
    unit: '%',
    digits: 0,
    hardware: ['DHT11'],
  },
  {
    id: 'luminosidade_adc',
    name: 'Luminosidade (LDR)',
    short: 'Luz',
    unit: '',
    digits: 0,
    hardware: ['LDR'],
    // ADC de 12 bits do ESP32: 0 a 4095
    percent: (value) => Math.round((value / 4095) * 100),
  },
  {
    id: 'som',
    name: 'Som (variação do microfone)',
    short: 'Som',
    unit: '',
    digits: 0,
    hardware: ['microfone'],
  },
]
export const areaSensor = (id) => AREA_SENSORS.find((s) => s.id === id)

export function formatSensor(sensor, value, { percent = true } = {}) {
  if (value == null || !Number.isFinite(value)) return '—'
  const s = typeof sensor === 'string' ? areaSensor(sensor) : sensor
  const text = `${value.toLocaleString('pt-BR', { maximumFractionDigits: s?.digits ?? 1 })}${s?.unit ?? ''}`
  return percent && s?.percent ? `${text} (${s.percent(value)}%)` : text
}

// 'ok' com valor; 'off' quando o ESP32 diz que o sensor não está ligado;
// 'none' quando ainda não chegou leitura dele
export function sensorState(setor, sensor) {
  const value = setor?.leitura?.[sensor.id]
  if (value != null) return 'ok'
  if (setor?.sensores && !sensor.hardware.some((h) => setor.sensores.includes(h)))
    return 'off'
  return 'none'
}

// A área tem sensores de medição (o buzzer não manda leitura)?
export function hasSensors(setor) {
  if (setor?.sensores) return setor.sensores.some((s) => s !== 'buzzer' && s !== 'resistor 1k')
  return Boolean(setor?.leitura)
}

// ESP32 com sensores que parou de mandar leituras há mais que o limite dos Ajustes
export function staleSince(setor, minutes, now = Date.now()) {
  if (!hasSensors(setor)) return null
  const last = setor.leitura?.data ? Date.parse(setor.leitura.data) : null
  if (last && now - last <= minutes * 60000) return null
  return { last: setor.leitura?.data ?? null }
}

// Sensores ligados informados pelo ESP32 → opções da gravação
export function pickerFromHardware(list) {
  return {
    ldr: list.includes('LDR'),
    microfone: list.includes('microfone'),
    temperatura: list.includes('DHT11')
      ? 'dht11'
      : list.includes('termistor')
        ? list.includes('resistor 1k')
          ? 'termistor1k'
          : 'termistor'
        : 'nenhum',
    buzzer: list.includes('buzzer'),
  }
}
