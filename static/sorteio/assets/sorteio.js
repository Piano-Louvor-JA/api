// Cadastro do sorteio online. Sem dependências: abre rápido em rede ruim.
(() => {
  const TEXTS = {
    pt: {
      raffle: 'Sorteio', loading: 'Carregando…', retry: 'Tentar de novo',
      name: 'Nome e sobrenome', phone: 'Celular com DDD',
      phoneHint: 'Serve para evitar cadastro repetido e conferir o ganhador.',
      join: 'Participar do sorteio',
      privacy: 'Usamos seu nome e celular só neste sorteio. O número completo não fica gravado, e tudo é apagado em até 24 horas.',
      minors: 'Crianças: o responsável se cadastra e depois inclui a criança pelo nome.',
      confirmed: 'está no sorteio. Boa sorte!',
      addTitle: 'Incluir outra pessoa',
      addHint: 'Para crianças ou quem está com você e não tem celular.',
      add: 'Incluir no sorteio', remaining: 'Você ainda pode incluir {n}.',
      noneLeft: 'Você já incluiu o máximo de pessoas.',
      closedDone: 'As inscrições foram encerradas. Seu cadastro está valendo.',
      another: 'Cadastrar alguém com outro celular',
      not_found: 'Este sorteio não existe ou já terminou.',
      closed: 'As inscrições deste sorteio estão fechadas.',
      full: 'Este sorteio atingiu o limite de inscritos.',
      invalid_name: 'Escreva o nome e o sobrenome.',
      invalid_phone: 'Confira o número: DDD e 9 dígitos, como (71) 98765-1234.',
      already_registered: 'Este celular já está cadastrado neste sorteio.',
      device_registered: 'Este aparelho já fez um cadastro neste sorteio.',
      companion_duplicate: 'Este nome já foi incluído.',
      companion_limit: 'Você já incluiu o máximo de pessoas.',
      holder_not_found: 'Seu cadastro não está mais neste sorteio. Fale com o organizador.',
      too_many: 'Muita gente se cadastrando agora. Espere um pouco e tente de novo.',
      rejected: 'Não deu para confirmar. Espere alguns segundos e envie de novo.',
      offline: 'Sem conexão. Verifique a internet e tente de novo.',
    },
    en: {
      raffle: 'Prize draw', loading: 'Loading…', retry: 'Try again',
      name: 'First and last name', phone: 'Mobile number with area code',
      phoneHint: 'Used to avoid repeated entries and to check the winner. Outside Brazil, start with + and the country code.',
      join: 'Enter the draw',
      privacy: 'We use your name and number only for this draw. The full number is not stored, and everything is deleted within 24 hours.',
      minors: 'Children: a parent or guardian enters first, then adds the child by name.',
      confirmed: 'is in the draw. Good luck!',
      addTitle: 'Add another person',
      addHint: 'For children or someone with you who has no phone.',
      add: 'Add to the draw', remaining: 'You can still add {n}.',
      noneLeft: 'You have added the maximum number of people.',
      closedDone: 'Entries are closed. Your entry is valid.',
      another: 'Enter someone with another number',
      not_found: 'This draw does not exist or has ended.',
      closed: 'Entries for this draw are closed.',
      full: 'This draw has reached its entry limit.',
      invalid_name: 'Enter the first and last name.',
      invalid_phone: 'Check the number. Outside Brazil, start with + and the country code.',
      already_registered: 'This number is already in this draw.',
      device_registered: 'This device has already been used to enter this draw.',
      companion_duplicate: 'This name has already been added.',
      companion_limit: 'You have added the maximum number of people.',
      holder_not_found: 'Your entry is no longer in this draw. Talk to the organizer.',
      too_many: 'Many people are entering right now. Wait a moment and try again.',
      rejected: 'We could not confirm it. Wait a few seconds and send again.',
      offline: 'No connection. Check your internet and try again.',
    },
    es: {
      raffle: 'Sorteo', loading: 'Cargando…', retry: 'Intentar de nuevo',
      name: 'Nombre y apellido', phone: 'Celular con código de área',
      phoneHint: 'Sirve para evitar registros repetidos y verificar al ganador. Fuera de Brasil, empieza con + y el código del país.',
      join: 'Participar en el sorteo',
      privacy: 'Usamos tu nombre y celular solo en este sorteo. El número completo no se guarda y todo se borra en 24 horas como máximo.',
      minors: 'Niños: el responsable se registra y luego incluye al niño por su nombre.',
      confirmed: 'está en el sorteo. ¡Buena suerte!',
      addTitle: 'Incluir a otra persona',
      addHint: 'Para niños o quien está contigo y no tiene celular.',
      add: 'Incluir en el sorteo', remaining: 'Todavía puedes incluir a {n}.',
      noneLeft: 'Ya incluiste el máximo de personas.',
      closedDone: 'Las inscripciones se cerraron. Tu registro es válido.',
      another: 'Registrar a alguien con otro celular',
      not_found: 'Este sorteo no existe o ya terminó.',
      closed: 'Las inscripciones de este sorteo están cerradas.',
      full: 'Este sorteo alcanzó el límite de inscritos.',
      invalid_name: 'Escribe el nombre y el apellido.',
      invalid_phone: 'Revisa el número. Fuera de Brasil, empieza con + y el código del país.',
      already_registered: 'Este celular ya está registrado en este sorteo.',
      device_registered: 'Este dispositivo ya hizo un registro en este sorteo.',
      companion_duplicate: 'Este nombre ya fue incluido.',
      companion_limit: 'Ya incluiste el máximo de personas.',
      holder_not_found: 'Tu registro ya no está en este sorteo. Habla con el organizador.',
      too_many: 'Muchas personas se están registrando ahora. Espera un momento e intenta de nuevo.',
      rejected: 'No pudimos confirmarlo. Espera unos segundos y envía de nuevo.',
      offline: 'Sin conexión. Revisa tu internet e intenta de nuevo.',
    },
  }
  const language = (navigator.language || 'pt').slice(0, 2)
  const lang = TEXTS[language] ? language : 'en'
  const text = (key) => TEXTS[lang][key] || TEXTS[lang].offline

  const $ = (id) => document.getElementById(id)
  const code = decodeURIComponent(location.pathname.split('/')[2] || '')
  const api = `/v1/raffles/${encodeURIComponent(code)}`
  const openedAt = Date.now()
  let raffle = null
  let me = null

  // Navegação privada pode negar o armazenamento: vale só enquanto a página está aberta.
  const memory = {}
  const store = {
    get(key) { try { return localStorage.getItem(key) } catch { return memory[key] || null } },
    set(key, value) { memory[key] = value; try { localStorage.setItem(key, value) } catch { /* memória */ } },
    remove(key) { delete memory[key]; try { localStorage.removeItem(key) } catch { /* memória */ } },
  }
  const TOKEN_KEY = `sorteio:${code.toUpperCase()}`
  function deviceId() {
    let id = store.get('sorteio:aparelho')
    if (!id) {
      id = Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, '0')).join('')
      store.set('sorteio:aparelho', id)
    }
    return id
  }

  async function call(path, payload) {
    const headers = {}
    const token = store.get(TOKEN_KEY)
    if (token) headers.Authorization = `Bearer ${token}`
    if (payload) headers['Content-Type'] = 'application/json'
    try {
      const response = await fetch(api + path, {
        method: payload ? 'POST' : 'GET',
        headers,
        body: payload ? JSON.stringify(payload) : undefined,
      })
      const data = await response.json()
      return response.ok ? { data } : { error: data.error }
    } catch {
      return { error: 'offline' }
    }
  }

  function show(id) {
    for (const section of ['loading', 'notice', 'holder-form', 'done']) $(section).hidden = section !== id
  }
  function notice(key) {
    $('notice-text').textContent = text(key)
    show('notice')
  }
  function fieldError(form, key, input) {
    const box = $(`${form}-error`)
    box.hidden = !key
    box.textContent = key ? text(key) : ''
    for (const field of $(`${form}-form`).querySelectorAll('input')) field.removeAttribute('aria-invalid')
    if (input) { input.setAttribute('aria-invalid', 'true'); input.focus() }
  }

  function renderDone() {
    $('done-name').textContent = me.name
    $('companions').replaceChildren(...me.companions.map((name) => {
      const item = document.createElement('li')
      item.textContent = name
      return item
    }))
    const open = raffle.status === 'open'
    const left = Math.max(0, raffle.maxCompanions - me.companions.length)
    $('companion-form').hidden = !open || raffle.maxCompanions === 0
    for (const field of $('companion-form').querySelectorAll('input, button')) field.disabled = left === 0
    $('remaining').textContent = left > 0 ? text('remaining').replace('{n}', left) : text('noneLeft')
    $('closed-note').hidden = open
    $('another').hidden = !open || raffle.onePerDevice
    show('done')
  }

  async function load() {
    show('loading')
    const { data, error } = await call('')
    if (error) return notice(error)
    raffle = data
    if (raffle.title) {
      $('title').textContent = raffle.title
      document.title = `${raffle.title} · Louvor JA`
    }
    if (raffle.me) { me = raffle.me; return renderDone() }
    if (store.get(TOKEN_KEY)) return notice('holder_not_found')
    if (raffle.status !== 'open') return notice('closed')
    show('holder-form')
  }

  /** Envia uma vez por vez: toque duplo não vira dois pedidos. */
  function onSubmit(form, send) {
    form.addEventListener('submit', async (event) => {
      event.preventDefault()
      const button = form.querySelector('button[type="submit"]')
      if (button.disabled) return
      button.disabled = true
      try { await send() } finally { button.disabled = false }
      if (me) renderDone()
    })
  }

  onSubmit($('holder-form'), async () => {
    fieldError('holder', null)
    const { data, error } = await call('/entries', {
      name: $('name').value,
      phone: $('phone').value,
      website: $('website').value,
      device: deviceId(),
      elapsedMs: Date.now() - openedAt,
    })
    if (error === 'closed' || error === 'not_found' || error === 'full') return notice(error)
    if (error) {
      const input = { invalid_name: $('name'), invalid_phone: $('phone'), already_registered: $('phone') }[error]
      return fieldError('holder', error, input)
    }
    store.set(TOKEN_KEY, data.holderToken)
    me = { name: data.name, companions: [] }
  })

  onSubmit($('companion-form'), async () => {
    fieldError('companion', null)
    const input = $('companion')
    const { data, error } = await call('/companions', { name: input.value })
    if (error === 'closed') { raffle.status = 'closed'; return }
    if (error === 'holder_not_found' || error === 'not_found') { me = null; return notice(error) }
    if (error) return fieldError('companion', error, input)
    me.companions.push(data.name)
    input.value = ''
  })

  $('retry').addEventListener('click', load)
  $('another').addEventListener('click', () => {
    store.remove(TOKEN_KEY)
    me = null
    $('holder-form').reset()
    show('holder-form')
  })

  document.documentElement.lang = lang === 'pt' ? 'pt-BR' : lang
  for (const element of document.querySelectorAll('[data-t]')) element.textContent = text(element.dataset.t)
  load()
})()
