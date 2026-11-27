import { useEffect, useState } from 'react'
import { getCollection, getSettings } from '../services/api'

export function useData(interval) {
  const [state, setState] = useState({
    dispositivos: [],
    setores: [],
    eventos: [],
    configuracoes: { avisoSemDadosMin: 5, retencaoDias: 0 },
    alertas: [],
    loading: true,
    error: '',
    updated: null,
  })
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    let active = true
    let timer
    const controller = new AbortController()
    async function refresh() {
      try {
        // Cada área já traz a última leitura dos sensores; os alertas abertos
        // são sinalizados em todas as páginas
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)])
        const [dispositivos, setores, eventos, alertas, configuracoes] = await Promise.all([
          ...['dispositivos', 'setores', 'eventos', 'alertas'].map((resource) =>
            getCollection(resource, signal),
          ),
          getSettings(signal),
        ])
        if (active)
          setState({
            dispositivos,
            setores,
            eventos,
            configuracoes,
            alertas,
            loading: false,
            error: '',
            updated: new Date(),
          })
      } catch (error) {
        if (active)
          setState((previous) => ({
            ...previous,
            loading: false,
            error: `Não foi possível atualizar os dados. ${error.message}`,
          }))
      } finally {
        if (active) timer = setTimeout(refresh, interval * 1000)
      }
    }
    refresh()
    return () => {
      active = false
      controller.abort()
      clearTimeout(timer)
    }
  }, [interval, retry])
  return { ...state, refresh: () => setRetry((value) => value + 1) }
}
