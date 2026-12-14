import { useMemo, useState } from 'react'
import { BellRing, Pencil, Plus } from 'lucide-react'
import { PageHeader } from '../components/Shell'
import { DangerZone, Empty, Fields, Modal, Presence } from '../components/DataUI'
import { deleteSector, ringSector } from '../services/api'
import { VisitList } from '../components/Visits'
import DeviceSheet from '../components/DeviceSheet'
import { ago, eventDateTime, plural } from '../utils/format'
import { groupByPath, place, personName } from '../utils/places'
import { visits } from '../utils/events'
import { staleSince } from '../utils/sensors'
import { useNow } from '../hooks/useNow'
import { SensorSummary, SensorTiles } from '../components/SensorReadings'
import SensorChart from '../components/SensorChart'
import { AreaNamesForm } from '../components/NameEditor'
import AudioMessage from '../components/AudioMessage'

// "ESP32 sem enviar dados há 12 min" quando os sensores param de chegar
export function StaleNotice({ setor, minutes, now }) {
  const stale = staleSince(setor, minutes, now)
  if (!stale) return null
  return (
    <p className="stale-sensor" role="status">
      {stale.last
        ? `ESP32 sem enviar dados ${ago(stale.last, now)}`
        : 'ESP32 ainda não enviou dados dos sensores'}
    </p>
  )
}

// Toca o buzzer dos ESP32 da área. O aviso fica numa fila no servidor e o
// ESP32 busca a cada 3 s; aqui esperamos até ~10 s pela entrega.
function ringMessage(resultados) {
  const entregues = resultados.filter((r) => r.entregue).length
  const semBuzzer = resultados.filter((r) => r.buzzer === false).length
  if (entregues === resultados.length) return ['O ESP32 recebeu o aviso e tocou 3 bipes.', false]
  if (entregues) return [`${entregues} de ${resultados.length} ESP32 da área receberam o aviso.`, false]
  if (semBuzzer === resultados.length)
    return ['Nenhum ESP32 desta área foi gravado com o buzzer marcado.', true]
  return [
    'O ESP32 ainda não buscou o aviso: confira se está ligado e conectado. Se ele conectar no próximo minuto, toca.',
    true,
  ]
}

function BuzzerButton({ setor }) {
  const [state, setState] = useState({ busy: false, message: null, error: false })
  // Sensores informados pelo ESP32 ao conectar; null = ainda não informou
  const semBuzzer = setor.sensores && !setor.sensores.includes('buzzer')
  async function ring() {
    setState({ busy: true, message: null, error: false })
    try {
      const { resultados } = await ringSector(setor.id)
      const [message, error] = ringMessage(resultados)
      setState({ busy: false, message, error })
    } catch (error) {
      setState({ busy: false, error: true, message: error.message })
    }
  }
  return (
    <>
      <button className="button sheet-edit" onClick={ring} disabled={state.busy}>
        <BellRing size={18} aria-hidden="true" />
        {state.busy ? 'Esperando o ESP32…' : 'Tocar buzzer'}
      </button>
      {semBuzzer && (
        <p className="hint">
          O buzzer não foi marcado na gravação deste ESP32. Grave de novo com
          o buzzer marcado para receber os avisos.
        </p>
      )}
      {state.message && (
        <p className={state.error ? 'stale-sensor' : 'hint'} role="status">
          {state.message}
        </p>
      )}
    </>
  )
}

// Detalhes de uma área: quem está nela, sensores e movimentações
function AreaSheet({ setor, setores, dispositivos, eventos, configuracoes, updated, onSelect, onClose, onDeleted, onRenamed }) {
  const now = useNow()
  const { area, path } = place(setor.nome)
  const [chart, setChart] = useState(null)
  const [renaming, setRenaming] = useState(false)
  const reading = setor.leitura
  const present = dispositivos.filter((d) => d.setor === setor.nome && d.status === 'online')
  const recent = useMemo(
    () =>
      visits(
        eventos.filter((e) => [e.setor, e.origem, e.destino].includes(setor.nome)),
      ).slice(0, 12),
    [eventos, setor.nome],
  )
  return (
    <Modal side title={area} subtitle={path} onClose={onClose}>
      <Fields
        items={[
          ['Código da área', setor.codigo],
          [
            setor.receptores?.length > 1 ? 'ESP32 da área' : 'ESP32',
            setor.receptores?.join(', '),
          ],
          ['Descrição', setor.descricao],
          ['Sensores ligados', setor.sensores && (setor.sensores.join(', ') || 'nenhum')],
          ['Última leitura', reading && `${ago(reading.data, now)} (${eventDateTime(reading.data)})`],
          ['Último contato', setor.ultimoContato && ago(setor.ultimoContato, now)],
        ]}
      />
      <button className="button sheet-edit" onClick={() => setRenaming(true)}>
        <Pencil size={18} aria-hidden="true" />
        Editar nomes e descrição
      </button>
      <BuzzerButton setor={setor} />
      <h3 className="sheet-section">Áudio na caixa de som</h3>
      <AudioMessage setor={setor} />
      <h3 className="sheet-section">Sensores</h3>
      <StaleNotice setor={setor} minutes={configuracoes.avisoSemDadosMin} now={now} />
      <SensorTiles setor={setor} onOpen={setChart} />
      <p className="hint">Clique em um sensor para ver o histórico das leituras.</p>
      <h3 className="sheet-section">Aqui agora</h3>
      {present.length ? (
        <ul className="plain-list">
          {present.map((d) => (
            <li key={d.id}>
              <button className="link" onClick={() => onSelect(d.id)}>
                {personName(d)}
              </button>
              <Presence online />
            </li>
          ))}
        </ul>
      ) : (
        <p className="hint">Ninguém nesta área agora.</p>
      )}
      <h3 className="sheet-section">Movimentações</h3>
      {recent.length ? (
        <VisitList visits={recent} devices={dispositivos} onSelect={onSelect} withDate />
      ) : (
        <p className="hint">Nenhuma movimentação registrada nesta área.</p>
      )}
      <DangerZone
        label="Excluir área"
        warning="Apaga a área, os ESP32 associados, as detecções feitas nela e as regras de alerta dela. Se o ESP32 continuar ligado, a área volta a ser criada na próxima detecção."
        confirmText={`Excluir a área ${setor.nome} e todo o histórico dela? Não dá para desfazer.`}
        onConfirm={async () => {
          await deleteSector(setor.id)
          onDeleted()
        }}
      />
      {chart && (
        <SensorChart
          setor={setor}
          sensorId={chart}
          setores={setores}
          updated={updated}
          onClose={() => setChart(null)}
        />
      )}
      {renaming && (
        <AreaNamesForm
          setor={setor}
          onClose={(saved) => {
            setRenaming(false)
            if (saved) onRenamed()
          }}
        />
      )}
    </Modal>
  )
}

export default function Sectors({ setores, dispositivos, eventos, configuracoes, updated, onAdd, refresh }) {
  const now = useNow()
  const [selected, setSelected] = useState(null)
  const [device, setDevice] = useState(null)
  const setor = selected && setores.find((s) => s.id === selected)
  const deviceData = device && dispositivos.find((d) => d.id === device)

  return (
    <>
      <PageHeader
        title="Áreas"
        actions={
          <button className="button button-primary" onClick={onAdd}>
            <Plus size={18} aria-hidden="true" />
            Adicionar área
          </button>
        }
      >
        Cada área tem um ESP32 que detecta os chaveiros por perto.{' '}
        {plural(setores.length, 'área cadastrada', 'áreas cadastradas')}.
      </PageHeader>

      {setores.length === 0 ? (
        <Empty title="Nenhuma área cadastrada">
          Conecte um ESP32 ao computador e use Adicionar área para gravar o
          primeiro.
        </Empty>
      ) : (
        groupByPath(setores).map(({ path, areas }) => (
          <section className="board-group" key={path || 'sem-caminho'}>
            {path && <h2 className="board-path">{path}</h2>}
            <ul className="area-list">
              {areas.map((s) => {
                const count = dispositivos.filter(
                  (d) => d.setor === s.nome && d.status === 'online',
                ).length
                return (
                  <li key={s.id}>
                    <button className="area-row" onClick={() => setSelected(s.id)}>
                      <span className="area-row-name">
                        {place(s.nome).area}
                        <span className="sub">
                          {s.receptores?.length > 1
                            ? `${s.receptores.length} ESP32: ${s.receptores.join(', ')}`
                            : `ESP32 ${s.receptores?.[0] || 'não associado'}`}
                        </span>
                      </span>
                      <span className="area-row-stat">
                        <strong>{count}</strong> {count === 1 ? 'pessoa' : 'pessoas'}
                      </span>
                      <span className="area-row-stat">
                        {s.leitura ? (
                          <span className="sensor-chips">
                            <SensorSummary setor={s} now={now} />
                          </span>
                        ) : (
                          <span className="hint">Sem leitura de sensores</span>
                        )}
                        <StaleNotice setor={s} minutes={configuracoes.avisoSemDadosMin} now={now} />
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          </section>
        ))
      )}

      {setor && (
        <AreaSheet
          setor={setor}
          setores={setores}
          dispositivos={dispositivos}
          eventos={eventos}
          configuracoes={configuracoes}
          updated={updated}
          onRenamed={refresh}
          onSelect={setDevice}
          onClose={() => setSelected(null)}
          onDeleted={() => {
            setSelected(null)
            refresh()
          }}
        />
      )}
      {deviceData && (
        <DeviceSheet
          device={deviceData}
          onRenamed={refresh}
          eventos={eventos}
          onClose={() => setDevice(null)}
          onDeleted={() => {
            setDevice(null)
            refresh()
          }}
        />
      )}
    </>
  )
}
