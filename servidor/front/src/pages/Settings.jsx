import { useEffect, useState } from 'react'
import { Database, Info, Palette, Server, Tags } from 'lucide-react'
import { PageHeader } from '../components/Shell'
import { Segmented } from '../components/DataUI'
import {
  API_URL,
  getIdentification,
  getSettings,
  setLocalName,
  testConnection,
  updateSettings,
} from '../services/api'

const SECTIONS = [
  { id: 'geral', name: 'Tela e aparência', icon: Palette },
  { id: 'nomes', name: 'Nomes dos locais', icon: Tags },
  { id: 'sensores', name: 'Sensores e dados', icon: Database },
  { id: 'servidor', name: 'Servidor', icon: Server },
  { id: 'sobre', name: 'Sobre', icon: Info },
]
const SECTION_KEY = 'aquiiot.ajustes'

function storedSection() {
  try {
    const value = localStorage.getItem(SECTION_KEY)
    return SECTIONS.some((s) => s.id === value) ? value : 'geral'
  } catch {
    return 'geral'
  }
}

function General({ interval, onIntervalChange, theme, onThemeChange }) {
  return (
    <>
      <section className="setting">
        <div>
          <h2>Atualizar a cada</h2>
          <p className="hint">
            Com que frequência a tela consulta o servidor. Intervalos curtos
            mostram as mudanças mais cedo. Vale só para este navegador.
          </p>
        </div>
        <Segmented
          label="Atualizar a cada"
          value={interval}
          onChange={onIntervalChange}
          options={[2, 5, 10].map((n) => [n, `${n} s`])}
        />
      </section>
      <section className="setting">
        <div>
          <h2>Aparência</h2>
          <p className="hint">Automática segue o tema do sistema.</p>
        </div>
        <Segmented
          label="Aparência"
          value={theme}
          onChange={onThemeChange}
          options={[
            ['auto', 'Automática'],
            ['light', 'Clara'],
            ['dark', 'Escura'],
          ]}
        />
      </section>
    </>
  )
}

// Um nome editável do cadastro; o botão Salvar aparece quando há mudança
function NameRow({ code, label, value, level, onSaved }) {
  const [text, setText] = useState(value)
  const [state, setState] = useState('')
  const [synced, setSynced] = useState(value)
  // Nome mudou no servidor (ex.: renomeado pelo painel de uma área)
  if (synced !== value) {
    setSynced(value)
    setText(value)
  }
  const dirty = text.trim() !== value
  async function save(event) {
    event.preventDefault()
    if (!text.trim()) return setState('Informe um nome.')
    setState('Salvando…')
    try {
      onSaved(await setLocalName(code, text.trim()))
      setState('Salvo.')
    } catch (err) {
      setState(`Não foi possível salvar: ${err.message}`)
    }
  }
  return (
    <form className={`name-row level-${level}`} onSubmit={save}>
      <label>
        <span className="name-row-label">
          {label} <span className="sub">{code}</span>
        </span>
        <input value={text} onChange={(e) => setText(e.target.value)} maxLength={60} />
      </label>
      {dirty && <button className="button">Salvar</button>}
      {state && !dirty && <span className="hint name-row-state" role="status">{state}</span>}
    </form>
  )
}

const sortedEntries = (object) =>
  Object.entries(object || {}).sort(([a], [b]) => a.localeCompare(b))

function Names({ onChanged }) {
  const [catalog, setCatalog] = useState(null)
  const [error, setError] = useState('')
  const [code, setCode] = useState('')
  const [name, setName] = useState('')
  const [adding, setAdding] = useState('')
  useEffect(() => {
    getIdentification()
      .then(setCatalog)
      .catch((err) => setError(err.message))
  }, [])
  const saved = (next) => {
    setCatalog(next)
    onChanged()
  }
  async function add(event) {
    event.preventDefault()
    if (!/^(\d{2}){1,3}$/.test(code)) return setAdding('O código deve ter 2, 4 ou 6 dígitos.')
    if (!name.trim()) return setAdding('Informe o nome.')
    try {
      saved(await setLocalName(code, name.trim()))
      setCode('')
      setName('')
      setAdding('Nome salvo.')
    } catch (err) {
      setAdding(`Não foi possível salvar: ${err.message}`)
    }
  }

  return (
    <>
      <section className="setting setting-stack">
        <div>
          <h2>Nomes dos locais</h2>
          <p className="hint">
            O código de cada ESP32 segue o padrão PPSSAA: planta (PP), setor
            (SS) e área (AA). Os nomes daqui aparecem no painel e nas listas da
            gravação. Trocar o nome de uma planta ou de um setor muda o nome de
            todas as áreas dentro dele; o histórico continua ligado a elas.
          </p>
        </div>
        {error ? (
          <p className="flash-error" role="alert">
            Não foi possível carregar os nomes: {error}
          </p>
        ) : !catalog ? (
          <p className="loading" role="status">
            Carregando nomes…
          </p>
        ) : (
          <div className="name-tree">
            {sortedEntries(catalog.plantas).map(([pp, planta]) => (
              <div className="name-group" key={pp}>
                <NameRow code={pp} label="Planta" value={planta.nome} level={0} onSaved={saved} />
                {sortedEntries(planta.setores).map(([ss, setor]) => (
                  <div key={ss}>
                    <NameRow code={pp + ss} label="Setor" value={setor.nome} level={1} onSaved={saved} />
                    {sortedEntries(setor.areas).map(([aa, area]) => (
                      <NameRow key={aa} code={pp + ss + aa} label="Área" value={area} level={2} onSaved={saved} />
                    ))}
                  </div>
                ))}
              </div>
            ))}
          </div>
        )}
      </section>
      <section className="setting setting-stack">
        <div>
          <h2>Dar nome a um código novo</h2>
          <p className="hint">
            Para preparar uma planta, um setor ou uma área antes de gravar o
            ESP32. Ex.: 0105 é o setor 05 da planta 01.
          </p>
        </div>
        <form className="name-add" onSubmit={add}>
          <label className="field">
            <span>Código</span>
            <input
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
              inputMode="numeric"
              maxLength={6}
              placeholder="01, 0105 ou 010501"
            />
          </label>
          <label className="field">
            <span>Nome</span>
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
          </label>
          <button className="button">Salvar nome</button>
        </form>
        {adding && <p className="hint" role="status">{adding}</p>}
      </section>
    </>
  )
}

const RETENTION = [
  [0, 'Guardar para sempre'],
  [30, '30 dias'],
  [90, '90 dias'],
  [180, '180 dias'],
  [365, '1 ano'],
]

function SensorSettings({ onChanged }) {
  const [settings, setSettings] = useState(null)
  const [minutes, setMinutes] = useState('')
  const [state, setState] = useState('')
  useEffect(() => {
    getSettings()
      .then((s) => {
        setSettings(s)
        setMinutes(String(s.avisoSemDadosMin))
      })
      .catch((err) => setState(`Não foi possível carregar: ${err.message}`))
  }, [])
  async function save(changes) {
    setState('Salvando…')
    try {
      const result = await updateSettings(changes)
      setSettings(result)
      setMinutes(String(result.avisoSemDadosMin))
      setState(
        result.apagadas
          ? `Salvo. ${result.apagadas.toLocaleString('pt-BR')} leituras antigas apagadas.`
          : 'Salvo.',
      )
      onChanged()
    } catch (err) {
      setState(`Não foi possível salvar: ${err.message}`)
    }
  }
  function saveMinutes(event) {
    event.preventDefault()
    const value = Number(minutes)
    if (!Number.isInteger(value) || value < 1 || value > 1440)
      return setState('Use de 1 a 1440 minutos.')
    save({ avisoSemDadosMin: value })
  }
  function changeRetention(event) {
    const value = Number(event.target.value)
    if (
      value &&
      (!settings.retencaoDias || value < settings.retencaoDias) &&
      !confirm(
        `Apagar agora as leituras dos sensores com mais de ${value} dias? Detecções, movimentações e alertas não são apagados. Não dá para desfazer.`,
      )
    ) {
      event.target.value = String(settings.retencaoDias)
      return
    }
    save({ retencaoDias: value })
  }
  if (!settings)
    return (
      <p className="loading" role="status">
        {state || 'Carregando ajustes…'}
      </p>
    )
  return (
    <>
      <section className="setting">
        <div>
          <h2>Aviso de ESP32 sem dados</h2>
          <p className="hint">
            A área mostra um aviso quando o ESP32 dela, com sensores ligados,
            fica este tempo sem mandar leituras. Ele manda uma a cada 30 s.
          </p>
        </div>
        <form className="inline-form" onSubmit={saveMinutes}>
          <label className="field">
            <span>Minutos</span>
            <input
              type="number"
              min={1}
              max={1440}
              value={minutes}
              onChange={(e) => setMinutes(e.target.value)}
            />
          </label>
          <button className="button">Salvar</button>
        </form>
      </section>
      <section className="setting">
        <div>
          <h2>Guardar leituras dos sensores</h2>
          <p className="hint">
            Cada área grava cerca de 2.900 leituras por dia. Um limite evita
            que o banco da Raspberry Pi cresça sem parar. Leituras mais antigas
            são apagadas ao salvar e depois a cada 6 horas.
          </p>
        </div>
        <label className="field">
          <span>Guardar por</span>
          <select value={settings.retencaoDias} onChange={changeRetention}>
            {RETENTION.concat(
              RETENTION.some(([d]) => d === settings.retencaoDias)
                ? []
                : [[settings.retencaoDias, `${settings.retencaoDias} dias`]],
            ).map(([days, label]) => (
              <option key={days} value={days}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </section>
      {state && (
        <p className="hint settings-state" role="status">
          {state}
        </p>
      )}
    </>
  )
}

function ServerSection() {
  const [connection, setConnection] = useState('checking')
  async function check() {
    setConnection('checking')
    try {
      await testConnection()
      setConnection('online')
    } catch {
      setConnection('offline')
    }
  }
  useEffect(() => {
    let active = true
    testConnection()
      .then(() => active && setConnection('online'))
      .catch(() => active && setConnection('offline'))
    return () => {
      active = false
    }
  }, [])
  return (
    <section className="setting">
      <div>
        <h2>Servidor</h2>
        <p className="server-address">{API_URL || window.location.origin}</p>
        <p role="status" className={`server-state is-${connection}`}>
          {connection === 'checking'
            ? 'Verificando…'
            : connection === 'online'
              ? 'Conectado. Chaveiros, áreas e histórico respondem.'
              : 'Sem resposta. Confira se a API está rodando e se o endereço acima está certo (variável VITE_API_URL).'}
        </p>
      </div>
      <button className="button" disabled={connection === 'checking'} onClick={check}>
        Testar conexão
      </button>
    </section>
  )
}

function About() {
  return (
    <section className="setting setting-about">
      <div>
        <h2>Sobre o AquiIoT</h2>
        <p>
          Localização indoor por áreas: cada pessoa leva um chaveiro (ESP-01S) e
          o ESP32 de cada área informa ao servidor quem está por perto, junto
          com as leituras de temperatura, umidade, luminosidade e som. Projeto
          acadêmico, versão 1.1.
        </p>
      </div>
    </section>
  )
}

export default function Settings({ interval, onIntervalChange, theme, onThemeChange, onChanged }) {
  const [section, setSection] = useState(storedSection)
  const choose = (id) => {
    setSection(id)
    try {
      localStorage.setItem(SECTION_KEY, id)
    } catch {
      /* Vale só nesta sessão. */
    }
  }
  const current = SECTIONS.find((s) => s.id === section)
  return (
    <>
      <PageHeader title="Ajustes">
        Preferências deste navegador, nomes dos locais e dados do servidor.
      </PageHeader>
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="Seções dos ajustes">
          {SECTIONS.map(({ id, name, icon: Icon }) => (
            <button
              key={id}
              type="button"
              aria-current={section === id ? 'true' : undefined}
              onClick={() => choose(id)}
            >
              <Icon size={18} strokeWidth={1.8} aria-hidden="true" />
              {name}
            </button>
          ))}
        </nav>
        <div className="settings" aria-label={current.name} role="region">
          {section === 'geral' && (
            <General
              interval={interval}
              onIntervalChange={onIntervalChange}
              theme={theme}
              onThemeChange={onThemeChange}
            />
          )}
          {section === 'nomes' && <Names onChanged={onChanged} />}
          {section === 'sensores' && <SensorSettings onChanged={onChanged} />}
          {section === 'servidor' && <ServerSection />}
          {section === 'sobre' && <About />}
        </div>
      </div>
    </>
  )
}
