import { useState } from 'react'
import { Modal } from './DataUI'
import { saveDevice, setLocalName, updateSector } from '../services/api'
import { place } from '../utils/places'

// Formulário curto de nomes: salva só o que mudou e mostra o erro da API
function NamesForm({ title, subtitle, fields, hint, onSave, onClose }) {
  const [values, setValues] = useState(() =>
    Object.fromEntries(fields.map((f) => [f.id, f.value ?? ''])),
  )
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function submit(event) {
    event.preventDefault()
    const changed = fields.filter(
      (f) => values[f.id].trim() !== (f.value ?? '').trim(),
    )
    for (const f of changed)
      if (f.required && !values[f.id].trim()) return setError(`Informe ${f.label.toLowerCase()}.`)
    setBusy(true)
    setError('')
    try {
      for (const f of changed) await onSave(f, values[f.id].trim())
      onClose(true)
    } catch (err) {
      setError(`Não foi possível salvar: ${err.message}`)
      setBusy(false)
    }
  }
  return (
    <Modal title={title} subtitle={subtitle} onClose={() => onClose(false)}>
      <form className="flash-step" onSubmit={submit}>
        <fieldset className="flash-form" disabled={busy}>
          {fields.map((f) => (
            <label className="field" key={f.id}>
              <span>{f.label}</span>
              <input
                value={values[f.id]}
                onChange={(e) => setValues((v) => ({ ...v, [f.id]: e.target.value }))}
                maxLength={f.max ?? 60}
                required={f.required}
              />
              {f.help && <small>{f.help}</small>}
            </label>
          ))}
        </fieldset>
        {hint && <p className="hint">{hint}</p>}
        {error && (
          <p className="flash-error" role="alert">
            {error}
          </p>
        )}
        <div className="form-actions">
          <button type="button" className="button button-quiet" onClick={() => onClose(false)}>
            Cancelar
          </button>
          <button className="button button-primary" disabled={busy}>
            {busy ? 'Salvando…' : 'Salvar'}
          </button>
        </div>
      </form>
    </Modal>
  )
}

// Área com código PPSSAA: nomes da planta, do setor e da área, mais a
// descrição. Área sem código (nome livre): o nome inteiro e a descrição.
export function AreaNamesForm({ setor, onClose }) {
  const { area, setor: grupo, planta } = place(setor.nome)
  const codigo = setor.codigo
  const fields = codigo
    ? [
        { id: codigo, label: 'Nome da área', value: area, required: true },
        {
          id: codigo.slice(0, 4),
          label: 'Nome do setor',
          value: grupo,
          required: true,
          help: 'Muda o nome em todas as áreas deste setor.',
        },
        {
          id: codigo.slice(0, 2),
          label: 'Nome da planta',
          value: planta,
          required: true,
          help: 'Muda o nome em todas as áreas desta planta.',
        },
      ]
    : [{ id: 'nome', label: 'Nome da área', value: setor.nome, required: true, max: 120 }]
  fields.push({
    id: 'descricao',
    label: 'Descrição (opcional)',
    value: setor.descricao ?? '',
    max: 1000,
  })
  return (
    <NamesForm
      title="Editar nomes"
      subtitle={codigo ? `Área ${codigo}` : undefined}
      fields={fields}
      hint="Os nomes ficam no servidor e aparecem no painel e na gravação. O histórico continua ligado à área."
      onSave={(f, value) =>
        f.id === 'descricao' || f.id === 'nome'
          ? updateSector(setor.id, { [f.id]: value })
          : setLocalName(f.id, value)
      }
      onClose={onClose}
    />
  )
}

export function DeviceNameForm({ device, onClose }) {
  return (
    <NamesForm
      title="Editar nome"
      subtitle={`Chaveiro ${device.id}`}
      fields={[
        { id: 'nome', label: 'Nome de quem usa o chaveiro', value: device.nome ?? '', required: true },
      ]}
      hint="O nome do painel passa a valer mais que o gravado no chaveiro."
      onSave={(f, value) => saveDevice(device.id, value)}
      onClose={onClose}
    />
  )
}
