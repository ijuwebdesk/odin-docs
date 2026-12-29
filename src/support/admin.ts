/**
 * The support inbox at /admin. Hash routes:
 *   #/open  #/answered  #/closed  #/all   ticket lists
 *   #/outreach                            sales pitches and other unsolicited mail, never drafted
 *   #/search/refund                       tickets in any folder matching the search box
 *   #/t/1001                              one ticket, inside the last list or search
 *   #/insights                            chat stats and doc gaps
 *   #/articles                            "was this page helpful?" votes and comments
 *   #/knowledge                           how the AI drafts are doing, and the facts they learn
 */
import { escapeHtml, renderMarkdown, timeAgo, visibleAnswer } from './render'

type Ticket = {
  id: number
  name: string
  email: string
  subject: string
  question: string
  status: 'open' | 'answered' | 'closed' | 'outreach'
  draft: string | null
  draft_notes: string | null
  draft_status: 'pending' | 'ready' | 'failed' | 'skipped'
  draft_model: string | null
  draft_updated_at: number | null
  created_at: number
  updated_at: number
}
/** A row in the ticket list; `snippet` is the matching text when it came from a search. */
type ListedTicket = Ticket & { snippet?: string }
/** Another ticket from the same customer. */
type PastTicket = Pick<Ticket, 'id' | 'subject' | 'status' | 'created_at' | 'updated_at'>
type TicketDetail = {
  ticket: Ticket
  transcript: ChatTurn[]
  thread: ThreadMessage[]
  attachments: Attachment[]
  history: PastTicket[]
}
type ChatTurn = { role: 'user' | 'assistant'; content: string }
type ThreadMessage = { id: number; direction: 'in' | 'out'; body: string; author: string | null; created_at: number }
type Attachment = {
  id: number
  message_id: number | null
  filename: string
  content_type: string
  size: number
  inline: number
}

/** Limits on images attached to a reply, as enforced in server/attachments.js. */
const MAX_REPLY_IMAGES = 10
const MAX_REPLY_BYTES = 15 * 1024 * 1024

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']
/** Inline images this small are signature logos; they're still listed, just not previewed. */
const LOGO_SIZE = 20 * 1024

function fileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/** Thumbnails for screenshots, links for everything else. Images and PDFs open in the viewer. */
function renderAttachments(list: Attachment[]) {
  if (!list.length) return ''
  return `<div class="attachments">${list
    .map((a) => {
      const href = `/api/admin/attachments/${a.id}`
      const preview = IMAGE_TYPES.includes(a.content_type) && !(a.inline && a.size < LOGO_SIZE)
      const kind = IMAGE_TYPES.includes(a.content_type) ? 'image' : a.content_type === 'application/pdf' ? 'pdf' : ''
      return `<a class="attachment" href="${href}" ${kind ? `data-view="${kind}"` : 'download'} data-name="${escapeHtml(a.filename)}" title="${escapeHtml(a.filename)}">
          ${preview ? `<img src="${href}" alt="" loading="lazy" />` : '<span class="file-icon" aria-hidden="true">📎</span>'}
          <span class="file-name">${escapeHtml(a.filename)}</span>
          <span class="file-size">${fileSize(a.size)}</span>
        </a>`
    })
    .join('')}</div>`
}

/** Escaped text with every search word highlighted. */
function highlight(text: string, query: string) {
  const words = query
    .split(/\s+/)
    .map((w) => w.replace(/^#(?=\d)/, ''))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  if (!words.length) return escapeHtml(text)
  // split() with a capture group puts the matches at the odd positions.
  return text
    .split(new RegExp(`(${words.join('|')})`, 'gi'))
    .map((part, i) => (i % 2 ? `<mark>${escapeHtml(part)}</mark>` : escapeHtml(part)))
    .join('')
}

const ref = (id: number) => `SILK-${id}`
/** A draft still pending after this long has died with its request; offer to regenerate. */
const STALE_DRAFT_MS = 2 * 60_000

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/admin${path}`, {
    ...init,
    // Form data sets its own type, with the boundary between its parts.
    headers: init?.body instanceof FormData ? init.headers : { 'Content-Type': 'application/json', ...init?.headers },
  })
  if (res.status === 401) {
    // The Access session expired; a full load sends the browser back through login.
    location.reload()
    throw new Error('Signed out')
  }
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`)
  return data
}

export function initAdmin(root: HTMLElement) {
  const $ = <T extends HTMLElement>(sel: string) => root.querySelector<T>(sel)!
  const layout = $('[data-layout]')
  const list = $('[data-list]')
  const detail = $('[data-detail]')
  const insights = $('[data-insights]')
  const searchForm = $<HTMLFormElement>('[data-search]')
  const searchInput = $<HTMLInputElement>('[data-search-input]')
  const viewer = $<HTMLDialogElement>('[data-viewer]')
  const toastEl = $('[data-toast]')

  let tab = 'open'
  let query = '' // while set, the list shows search results instead of the tab
  let searchTimer = 0
  let listRequest = 0
  let historyOpen = true // stays as the admin left it from ticket to ticket
  const replyImages = new Map<number, File[]>() // picked but not sent yet, by ticket
  const pastOpen = new Set<number>() // past tickets expanded on the open ticket
  let openId: number | null = null
  let pollTimer = 0
  let saveTimer = 0
  let toastTimer = 0

  function toast(message: string) {
    toastEl.textContent = message
    toastEl.hidden = false
    clearTimeout(toastTimer)
    toastTimer = window.setTimeout(() => (toastEl.hidden = true), 3500)
  }

  function markTab(name: string) {
    root.querySelectorAll<HTMLAnchorElement>('[data-tab]').forEach((a) => {
      if (a.dataset.tab === name) a.setAttribute('aria-current', 'page')
      else a.removeAttribute('aria-current')
    })
  }

  const listHash = () => (query ? `#/search/${encodeURIComponent(query)}` : `#/${tab}`)
  const backLink = () => `<a class="back" href="${listHash()}">← ${query ? 'Search results' : 'All tickets'}</a>`

  // ── List ─────────────────────────────────────────────────────────────────
  async function loadList() {
    const request = ++listRequest
    const shown = query
    const data = await api<{
      admin: string
      tickets: ListedTicket[]
      counts: Record<string, number>
    }>(shown ? `/tickets?q=${encodeURIComponent(shown)}` : `/tickets?status=${tab}`)
    if (request !== listRequest) return // a newer search or tab is on its way
    $('[data-who]').textContent = `Signed in as ${data.admin}`
    for (const [status, n] of Object.entries(data.counts)) {
      const el = root.querySelector(`[data-count="${status}"]`)
      if (el) el.textContent = n ? String(n) : ''
    }

    const found = data.tickets.length
    const heading = shown && found
      ? `<p class="results">${found === 200 ? 'First 200 matches' : `${found} ${found === 1 ? 'match' : 'matches'}`} in all folders</p>`
      : ''
    list.innerHTML = found
      ? heading + data.tickets
          .map(
            (t) => `<a class="item" href="#/t/${t.id}" data-id="${t.id}" aria-current="${t.id === openId}">
              <div class="item-top"><span>${highlight(ref(t.id), shown)} · ${timeAgo(t.created_at)}</span>${draftPill(t)}</div>
              <div class="item-subject">${highlight(t.subject, shown)}</div>
              <div class="item-from">${highlight(shown ? `${t.name} · ${t.email}` : t.name, shown)}</div>
              ${t.snippet ? `<div class="item-snippet">${highlight(t.snippet, shown)}</div>` : ''}
            </a>`,
          )
          .join('')
      : `<p class="empty">${
          shown
            ? `No tickets match “${escapeHtml(shown)}”. Every word has to appear somewhere in the ticket, so try fewer.`
            : tab === 'open'
              ? 'Inbox zero. Nothing waiting on you.'
              : tab === 'outreach'
                ? 'No outreach. Sales pitches and other unsolicited mail land here, without an AI draft or an alert.'
                : 'No tickets here.'
        }</p>`
  }

  function draftPill(t: Pick<Ticket, 'status' | 'draft_status' | 'draft' | 'draft_updated_at'>) {
    if (t.status !== 'open') return `<span class="pill">${t.status}</span>`
    if (t.draft_status === 'pending' && !isStale(t)) return `<span class="pill pending">drafting</span>`
    if (t.draft_status === 'failed' || t.draft_status === 'pending') return `<span class="pill failed">no draft</span>`
    return t.draft ? `<span class="pill ready">draft ready</span>` : ''
  }

  function isStale(t: Pick<Ticket, 'draft_updated_at'>) {
    return !t.draft_updated_at || Date.now() - t.draft_updated_at > STALE_DRAFT_MS
  }

  // ── One ticket ───────────────────────────────────────────────────────────
  async function loadTicket(id: number) {
    clearTimeout(pollTimer)
    const data = await api<TicketDetail>(`/tickets/${id}`)
    const { ticket } = data
    if (openId !== id) return // the admin moved on while this loaded
    renderTicket(data)

    // A draft is being written in the background; check back until it lands.
    if (ticket.draft_status === 'pending' && !isStale(ticket)) {
      pollTimer = window.setTimeout(() => openId === id && loadTicket(id), 3000)
    }
  }

  /** What the customer first wrote, their AI chat if there was one, and every email since. */
  function renderConversation({ ticket: t, transcript, thread, attachments }: TicketDetail) {
    const attachedTo = (messageId: number | null) => renderAttachments(attachments.filter((a) => a.message_id === messageId))
    return `
      <div class="message"><span class="message-label">${escapeHtml(t.name)} wrote</span><div class="text">${escapeHtml(t.question)}</div>${attachedTo(null)}</div>

      ${
        transcript.length
          ? `<details>
              <summary>Their chat with the AI before asking for help (${transcript.length} messages)</summary>
              ${transcript
                .map(
                  (m) => `<div class="turn"><b>${m.role === 'user' ? escapeHtml(t.name) : 'AI assistant'}</b>
                    <div class="sl-markdown-content">${
                      m.role === 'user' ? escapeHtml(m.content) : renderMarkdown(visibleAnswer(m.content))
                    }</div></div>`,
                )
                .join('')}
            </details>`
          : ''
      }

      ${thread
        .map(
          (m) => `<div class="message ${m.direction}">
            <span class="message-label">${m.direction === 'out' ? `Sent by ${escapeHtml(m.author ?? 'Silk team')}` : escapeHtml(t.name)}
              · ${new Date(m.created_at).toLocaleString()}</span>
            <div class="text">${escapeHtml(m.body)}</div>${attachedTo(m.id)}</div>`,
        )
        .join('')}
    `
  }

  /** The customer's other tickets. Each expands in place to its whole conversation. */
  function renderHistory(history: PastTicket[]) {
    if (!history.length) return '<p class="sub">First ticket from this customer.</p>'
    const open = history.filter((h) => h.status === 'open').length
    return `<details data-history ${historyOpen ? 'open' : ''}>
        <summary>${history.length} other ${history.length === 1 ? 'ticket' : 'tickets'} from this customer${open ? ` · ${open} open` : ''}</summary>
        ${history
          .map(
            (h) => `<details class="past" data-past="${h.id}" ${pastOpen.has(h.id) ? 'open' : ''}>
              <summary><span class="past-subject">${escapeHtml(h.subject)}</span>
                <span class="past-meta">${ref(h.id)} · ${new Date(h.created_at).toLocaleDateString()}</span>
                <span class="pill">${h.status}</span></summary>
              <a class="past-open" href="#/t/${h.id}">Open this ticket</a>
              <div data-past-body><p class="placeholder">Loading…</p></div>
            </details>`,
          )
          .join('')}
      </details>`
  }

  function wireHistory() {
    const section = detail.querySelector<HTMLDetailsElement>('[data-history]')
    section?.addEventListener('toggle', () => (historyOpen = section.open))
    detail.querySelectorAll<HTMLDetailsElement>('[data-past]').forEach((past) => {
      const id = Number(past.dataset.past)
      const body = past.querySelector<HTMLElement>('[data-past-body]')!
      let loaded = false
      // Also fires for one rendered already open, so a redraw reloads what was expanded.
      past.addEventListener('toggle', async () => {
        if (!past.isConnected) return
        if (!past.open) return void pastOpen.delete(id)
        pastOpen.add(id)
        if (loaded) return
        loaded = true
        try {
          body.innerHTML = renderConversation(await api<TicketDetail>(`/tickets/${id}`))
        } catch (err) {
          loaded = false
          body.innerHTML = `<p class="placeholder">Couldn’t load it: ${escapeHtml((err as Error).message)}</p>`
        }
      })
    })
  }

  // ── Images attached to the reply ─────────────────────────────────────────
  /** Picking, pasting or dropping images onto the reply. They upload when it's sent. */
  function wireReplyImages(id: number, draft: HTMLTextAreaElement) {
    const composer = detail.querySelector<HTMLElement>('.composer')!
    const picker = composer.querySelector<HTMLInputElement>('[data-image-picker]')!
    const strip = composer.querySelector<HTMLElement>('[data-reply-images]')!

    function show() {
      strip.replaceChildren(
        ...(replyImages.get(id) ?? []).map((file) => {
          const item = document.createElement('div')
          item.className = 'reply-image'
          const img = document.createElement('img')
          img.alt = file.name
          img.src = URL.createObjectURL(file)
          img.onload = img.onerror = () => URL.revokeObjectURL(img.src)
          const name = document.createElement('span')
          name.textContent = `${file.name} · ${fileSize(file.size)}`
          const remove = document.createElement('button')
          remove.type = 'button'
          remove.textContent = '×'
          remove.setAttribute('aria-label', `Remove ${file.name}`)
          remove.addEventListener('click', () => {
            replyImages.set(id, (replyImages.get(id) ?? []).filter((f) => f !== file))
            show()
          })
          item.append(img, name, remove)
          return item
        }),
      )
    }

    function add(files: File[]) {
      if (!files.length || draft.disabled) return
      const images = files.filter((f) => IMAGE_TYPES.includes(f.type))
      const next = [...(replyImages.get(id) ?? []), ...images]
      if (next.length > MAX_REPLY_IMAGES) return toast(`Attach at most ${MAX_REPLY_IMAGES} images.`)
      if (next.reduce((n, f) => n + f.size, 0) > MAX_REPLY_BYTES) return toast('The images add up to more than 15 MB.')
      if (images.length < files.length) toast('Only PNG, JPEG, GIF and WebP images can be attached.')
      replyImages.set(id, next)
      show()
    }

    composer.querySelector('[data-attach]')!.addEventListener('click', () => picker.click())
    picker.addEventListener('change', () => {
      add([...(picker.files ?? [])])
      picker.value = '' // so the same file can be picked again after removing it
    })
    draft.addEventListener('paste', (e) => {
      const files = [...(e.clipboardData?.files ?? [])]
      // Copying from a document can carry a picture of the text along with it; the text is what's wanted.
      if (!files.length || e.clipboardData?.getData('text/plain')) return
      e.preventDefault()
      add(files)
    })
    composer.addEventListener('dragover', (e) => {
      if (e.dataTransfer?.types.includes('Files')) e.preventDefault()
    })
    composer.addEventListener('drop', (e) => {
      if (!e.dataTransfer?.files.length) return
      e.preventDefault()
      add([...e.dataTransfer.files])
    })
    show()
  }

  function renderTicket(data: TicketDetail) {
    const t = data.ticket
    const drafting = t.draft_status === 'pending' && !isStale(t)
    const closed = t.status === 'closed'
    const outreach = t.status === 'outreach'

    detail.innerHTML = `
      ${backLink()}
      <div class="head">
        <div>
          <h2>${escapeHtml(t.subject)}</h2>
          <div class="sub">${ref(t.id)} · ${escapeHtml(t.name)}
            &lt;<a href="mailto:${escapeHtml(t.email)}">${escapeHtml(t.email)}</a>&gt;
            · ${new Date(t.created_at).toLocaleString()}</div>
        </div>
        <div class="actions" style="margin:0">
          <span class="pill">${t.status}</span>
          ${
            outreach
              ? `<button type="button" class="btn" data-status="open"
                  title="Move it to the inbox and draft a reply">Not outreach</button>`
              : `${closed ? '' : `<button type="button" class="btn" data-status="outreach"
                  title="No draft or alert, now or for later mail from this sender">Mark as outreach</button>`}
                <button type="button" class="btn" data-status="${closed ? 'open' : 'closed'}">
                  ${closed ? 'Reopen' : 'Close'}</button>`
          }
        </div>
      </div>

      ${renderHistory(data.history)}
      ${renderConversation(data)}

      <div class="composer">
        <div class="composer-head">
          ${drafting ? 'AI is drafting a reply…' : t.draft ? 'AI draft' : 'Reply'}
          ${t.status === 'open' ? draftPill(t) : ''}
          ${t.draft_model && t.draft ? `<span class="model">${escapeHtml(t.draft_model)}</span>` : ''}
        </div>
        ${
          t.draft_notes
            ? `<div class="notes"><b>${t.draft_status === 'failed' ? 'Problem' : outreach ? 'Outreach' : 'Notes from the AI'}:</b>\n${escapeHtml(t.draft_notes)}</div>`
            : ''
        }
        <textarea data-draft aria-label="Reply to ${escapeHtml(t.name)}" ${drafting ? 'disabled' : ''}
          placeholder="${drafting ? 'The draft will appear here in a few seconds.' : 'Write a reply, or generate a draft below.'}"
        >${escapeHtml(t.draft ?? '')}</textarea>
        <div class="reply-images" data-reply-images></div>
        <input type="file" data-image-picker accept="${IMAGE_TYPES.join(',')}" multiple hidden />
        <div class="actions">
          <button type="button" class="btn primary" data-send ${drafting ? 'disabled' : ''}>Approve &amp; send</button>
          <button type="button" class="btn" data-attach ${drafting ? 'disabled' : ''}
            title="Or paste or drop images onto the reply">Attach images</button>
          <label class="check"><input type="checkbox" data-close-after /> Close after sending</label>
          <span class="hint">⌘/Ctrl + Enter sends</span>
        </div>
        <div class="actions">
          <div class="regen">
            <input type="text" data-note maxlength="1000"
              placeholder="Steer the AI (optional): e.g. “mention the permissions reset”" />
            <button type="button" class="btn" data-regenerate ${drafting ? 'disabled' : ''}>
              ${t.draft ? 'Regenerate' : 'Generate draft'}</button>
          </div>
        </div>
      </div>`

    wireHistory()
    const draft = detail.querySelector<HTMLTextAreaElement>('[data-draft]')!
    const send = detail.querySelector<HTMLButtonElement>('[data-send]')!
    const regenerate = detail.querySelector<HTMLButtonElement>('[data-regenerate]')!
    const note = detail.querySelector<HTMLInputElement>('[data-note]')!

    wireReplyImages(t.id, draft)

    // Edits are saved as you type, so a half-written reply survives a reload.
    draft.addEventListener('input', () => {
      clearTimeout(saveTimer)
      saveTimer = window.setTimeout(
        () => api(`/tickets/${t.id}`, { method: 'PATCH', body: JSON.stringify({ draft: draft.value }) }),
        800,
      )
    })
    draft.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send.click()
    })

    send.addEventListener('click', async () => {
      const body = draft.value.trim()
      if (!body) return toast('The reply is empty.')
      clearTimeout(saveTimer)
      send.disabled = true
      send.textContent = 'Sending…'
      try {
        const close = detail.querySelector<HTMLInputElement>('[data-close-after]')!.checked
        const form = new FormData()
        form.set('body', body)
        form.set('close', String(close))
        for (const file of replyImages.get(t.id) ?? []) form.append('images', file)
        await api(`/tickets/${t.id}/reply`, { method: 'POST', body: form })
        replyImages.delete(t.id)
        toast(`Reply sent to ${t.email}`)
        await Promise.all([loadList(), loadTicket(t.id)])
      } catch (err) {
        toast((err as Error).message)
        send.disabled = false
        send.textContent = 'Approve & send'
      }
    })

    regenerate.addEventListener('click', async () => {
      regenerate.disabled = true
      send.disabled = true
      draft.disabled = true
      regenerate.textContent = 'Drafting…'
      try {
        await api(`/tickets/${t.id}/draft`, { method: 'POST', body: JSON.stringify({ note: note.value }) })
        await Promise.all([loadList(), loadTicket(t.id)])
      } catch (err) {
        toast((err as Error).message)
        await loadTicket(t.id)
      }
    })

    detail.querySelectorAll<HTMLButtonElement>('[data-status]').forEach((button) =>
      button.addEventListener('click', async () => {
        const status = button.dataset.status
        button.disabled = true
        try {
          await api(`/tickets/${t.id}`, { method: 'PATCH', body: JSON.stringify({ status }) })
          toast(
            status === 'outreach'
              ? 'Moved to Outreach. Later mail from this sender will go there too.'
              : outreach
                ? 'Moved to the inbox. Drafting a reply…'
                : status === 'closed'
                  ? 'Ticket closed'
                  : 'Ticket reopened',
          )
          await Promise.all([loadList(), loadTicket(t.id)])
        } catch (err) {
          toast((err as Error).message)
          button.disabled = false
        }
      }),
    )
  }

  // ── New ticket, on a customer's behalf ───────────────────────────────────
  function renderNewTicket() {
    detail.innerHTML = `
      ${backLink()}
      <h2>New ticket</h2>
      <p class="sub">For a request that reached you another way: a call, a DM, a chat. The AI drafts a
        reply as usual, and replies go to the customer by email.</p>
      <form class="new-ticket" data-new-ticket novalidate>
        <div class="field-row">
          <label><span>Customer name</span><input type="text" name="name" maxlength="100" required /></label>
          <label><span>Customer email</span><input type="email" name="email" maxlength="254" required /></label>
        </div>
        <label><span>Subject</span><input type="text" name="subject" maxlength="150" required /></label>
        <label><span>What do they need?</span>
          <textarea name="question" required placeholder="Their question or problem, in their words if you have them."></textarea>
        </label>
        <label class="check"><input type="checkbox" name="confirm" checked />
          Email the customer a confirmation with their ticket number</label>
        <div class="actions">
          <button type="submit" class="btn primary" data-create>Create ticket</button>
          <a href="${listHash()}">Cancel</a>
        </div>
      </form>`

    const form = detail.querySelector<HTMLFormElement>('[data-new-ticket]')!
    const create = form.querySelector<HTMLButtonElement>('[data-create]')!
    form.querySelector<HTMLInputElement>('[name="name"]')!.focus()
    form.addEventListener('submit', async (e) => {
      e.preventDefault()
      const data = new FormData(form)
      create.disabled = true
      create.textContent = 'Creating…'
      try {
        const { id } = await api<{ id: number }>('/tickets', {
          method: 'POST',
          body: JSON.stringify({
            name: data.get('name'),
            email: data.get('email'),
            subject: data.get('subject'),
            question: data.get('question'),
            confirm: data.get('confirm') === 'on',
          }),
        })
        toast(`${ref(id)} created`)
        tab = 'open'
        query = ''
        searchInput.value = ''
        location.hash = `#/t/${id}`
      } catch (err) {
        toast((err as Error).message)
        create.disabled = false
        create.textContent = 'Create ticket'
      }
    })
  }

  // ── Insights ─────────────────────────────────────────────────────────────
  async function loadInsights() {
    insights.innerHTML = '<p class="placeholder">Loading…</p>'
    const { totals, gaps } = await api<{
      totals: Record<string, number | null>
      gaps: {
        created_at: number
        question: string | null
        unanswered: number
        feedback: string | null
        ticket_id: number | null
        page: string | null
      }[]
    }>('/insights')
    const n = (k: string) => totals[k] ?? 0
    const conversations = n('conversations')
    const pct = (k: string) => (conversations ? `${Math.round((n(k) / conversations) * 100)}%` : '–')

    insights.innerHTML = `
      <div class="stats">
        <div class="stat"><b>${conversations}</b><span>chats, last 30 days</span></div>
        <div class="stat"><b>${pct('unanswered')}</b><span>the docs didn’t cover</span></div>
        <div class="stat"><b>${n('helpful')} / ${n('not_helpful')}</b><span>rated helpful / not</span></div>
        <div class="stat"><b>${pct('escalated')}</b><span>became a ticket</span></div>
      </div>
      <h2>Doc gaps</h2>
      <p class="hint">Questions the AI couldn’t answer, that were rated unhelpful, or that turned into tickets.
        Each one is a page or a paragraph the docs are missing.</p>
      ${
        gaps.length
          ? gaps
              .map(
                (g) => `<div class="gap">
                  <time>${timeAgo(g.created_at)}</time>
                  <div>${escapeHtml(g.question ?? '(no question)')}</div>
                  <div class="flags">
                    ${g.unanswered ? '<span class="pill failed">not in docs</span>' : ''}
                    ${g.feedback === 'down' ? '<span class="pill pending">unhelpful</span>' : ''}
                    ${g.ticket_id ? `<a class="pill" href="#/t/${g.ticket_id}">${ref(g.ticket_id)}</a>` : ''}
                  </div>
                </div>`,
              )
              .join('')
          : '<p class="placeholder">No gaps in the last 30 days.</p>'
      }`
  }

  // ── Article feedback ─────────────────────────────────────────────────────
  async function loadArticles() {
    insights.innerHTML = '<p class="placeholder">Loading…</p>'
    const { days, pages } = await api<{
      days: number
      pages: {
        page: string
        title: string
        yes: number
        no: number
        comments: { helpful: number; comment: string; created_at: number }[]
      }[]
    }>('/articles')

    const yes = pages.reduce((n, p) => n + p.yes, 0)
    const no = pages.reduce((n, p) => n + p.no, 0)
    const comments = pages.reduce((n, p) => n + p.comments.length, 0)
    const pct = (a: number, b: number) => (a + b ? `${Math.round((a / (a + b)) * 100)}%` : '–')

    insights.innerHTML = `
      <div class="stats">
        <div class="stat"><b>${yes + no}</b><span>votes, last ${days} days</span></div>
        <div class="stat"><b>${pct(yes, no)}</b><span>found the page helpful</span></div>
        <div class="stat"><b>${pages.filter((p) => p.no > 0).length}</b><span>pages with a thumbs down</span></div>
        <div class="stat"><b>${comments}</b><span>comments from readers</span></div>
      </div>
      <h2>Pages, least helpful first</h2>
      <p class="hint">Open a page to read what readers said was missing. Fix the page, and the Ask Silk AI
        learns the fix on the next deploy too.</p>
      ${
        pages.length
          ? pages
              .map(
                (p) => `<details class="article">
                  <summary>
                    <span class="article-title">${escapeHtml(p.title)}
                      <small><a href="${escapeHtml(p.page)}" target="_blank" rel="noopener">${escapeHtml(p.page)}</a></small></span>
                    <span class="votes">👍 ${p.yes} · 👎 ${p.no}${p.comments.length ? ` · 💬 ${p.comments.length}` : ''}</span>
                    <span class="meter" title="${pct(p.yes, p.no)} helpful"><span style="width:${p.yes + p.no ? (p.yes / (p.yes + p.no)) * 100 : 0}%"></span></span>
                  </summary>
                  ${
                    p.comments.length
                      ? `<ul class="comments">${p.comments
                          .map(
                            (c) => `<li><div class="meta">
                                <span class="pill ${c.helpful ? 'ready' : 'failed'}">${c.helpful ? 'helpful' : 'not helpful'}</span>
                                <span>${timeAgo(c.created_at)}</span></div>${escapeHtml(c.comment)}</li>`,
                          )
                          .join('')}</ul>`
                      : '<p class="hint">No comments yet, just votes.</p>'
                  }
                </details>`,
              )
              .join('')
          : '<p class="placeholder">No article feedback yet.</p>'
      }`
  }

  // ── Knowledge ────────────────────────────────────────────────────────────
  type Fact = {
    id: number
    fact: string
    audience: 'internal' | 'public'
    ticket_id: number | null
    subject: string | null
    created_at: number
  }

  async function loadKnowledge() {
    insights.innerHTML = '<p class="placeholder">Loading…</p>'
    const { days, totals, weeks, suggested, approved, playbook } = await api<{
      days: number
      totals: Record<string, number | null>
      weeks: { week: number; sent: number; match: number }[]
      suggested: Fact[]
      approved: Fact[]
      playbook: { updated_at: number; chars: number } | null
    }>('/knowledge')
    const n = (k: string) => totals[k] ?? 0
    const measured = n('used') + n('edited') + n('rewritten')
    const pct = (k: string) => (measured ? `${Math.round((n(k) / measured) * 100)}%` : '–')

    const audienceSelect = (f?: Fact) => `<select data-audience aria-label="Who may see this fact">
        <option value="internal" ${f?.audience !== 'public' ? 'selected' : ''}>Ticket drafts only</option>
        <option value="public" ${f?.audience === 'public' ? 'selected' : ''}>Also the help-site chat</option>
      </select>`
    const factCard = (f: Fact, actions: string) => `<div class="fact" data-fact="${f.id}">
        <textarea data-text aria-label="Fact">${escapeHtml(f.fact)}</textarea>
        <div class="fact-foot">
          ${audienceSelect(f)}
          <span class="hint">${f.ticket_id ? `from <a href="#/t/${f.ticket_id}">${ref(f.ticket_id)}</a>${f.subject ? ` · ${escapeHtml(f.subject)}` : ''}` : 'added by hand'} · ${timeAgo(f.created_at)}</span>
          <span class="fact-actions">${actions}</span>
        </div>
      </div>`

    insights.innerHTML = `
      <div class="stats">
        <div class="stat"><b>${n('sent')}</b><span>replies sent, last ${days} days</span></div>
        <div class="stat"><b>${pct('used')}</b><span>sent the AI draft (nearly) as is</span></div>
        <div class="stat"><b>${pct('edited')}</b><span>edited the draft</span></div>
        <div class="stat"><b>${pct('rewritten')}</b><span>rewrote it</span></div>
      </div>
      <p class="hint">Measured on replies that had an AI draft, by how much of the draft’s wording survived.
        ${n('no_draft') ? `${n('no_draft')} more were sent without a draft to compare (including all replies from before this was measured).` : ''}</p>
      ${
        weeks.length
          ? `<h2>Draft kept, by week</h2>${weeks
              .map(
                (w) => `<div class="week"><span>${new Date(w.week).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</span>
                  <span class="meter"><span style="width:${Math.round(w.match * 100)}%"></span></span>
                  <span class="votes">${Math.round(w.match * 100)}% · ${w.sent} ${w.sent === 1 ? 'reply' : 'replies'}</span></div>`,
              )
              .join('')}`
          : ''
      }

      <h2>Suggested facts ${suggested.length ? `<span class="pill pending">${suggested.length}</span>` : ''}</h2>
      <p class="hint">When a reply you send says something the docs and playbook don’t, the AI proposes it here.
        Approve it and the next draft knows it. Edit the wording first if it’s off.</p>
      ${
        suggested.length
          ? suggested
              .map((f) =>
                factCard(
                  f,
                  `<button type="button" class="btn primary" data-set="approved">Approve</button>
                   <button type="button" class="btn" data-set="dismissed">Dismiss</button>`,
                ),
              )
              .join('')
          : '<p class="placeholder">Nothing to review.</p>'
      }

      <h2>Approved facts</h2>
      <p class="hint">Every draft reads these, and the help-site chat reads the ones marked for it.
        <code>npm run playbook:sync</code> moves them into SUPPORT.md.</p>
      ${approved
        .map((f) =>
          factCard(
            f,
            `<button type="button" class="btn" data-set="approved">Save</button>
             <button type="button" class="btn" data-set="dismissed">Remove</button>`,
          ),
        )
        .join('')}
      <form class="fact" data-add>
        <textarea name="fact" placeholder="Add a fact by hand, e.g. “Refund requests go to Ijlal before anyone replies.”" aria-label="New fact"></textarea>
        <div class="fact-foot">${audienceSelect()}<span class="fact-actions"><button type="submit" class="btn">Add fact</button></span></div>
      </form>

      <h2>Internal playbook</h2>
      <p class="hint">${
        playbook
          ? `SUPPORT.md, curated, ${Math.round(playbook.chars / 1000)}k characters, synced ${timeAgo(playbook.updated_at)}.`
          : 'Not synced yet: drafts only know the public docs.'
      } Run <code>npm run playbook:sync</code> after SUPPORT.md changes.</p>`

    insights.querySelectorAll<HTMLElement>('[data-fact]').forEach((card) => {
      card.querySelectorAll<HTMLButtonElement>('[data-set]').forEach((button) =>
        button.addEventListener('click', async () => {
          button.disabled = true
          try {
            await api(`/knowledge/${card.dataset.fact}`, {
              method: 'PATCH',
              body: JSON.stringify({
                status: button.dataset.set,
                fact: card.querySelector<HTMLTextAreaElement>('[data-text]')!.value,
                audience: card.querySelector<HTMLSelectElement>('[data-audience]')!.value,
              }),
            })
            toast(button.dataset.set === 'dismissed' ? 'Fact removed' : 'Fact saved')
            await loadKnowledge()
          } catch (err) {
            toast((err as Error).message)
            button.disabled = false
          }
        }),
      )
    })
    const add = insights.querySelector<HTMLFormElement>('[data-add]')!
    add.addEventListener('submit', async (e) => {
      e.preventDefault()
      try {
        await api('/knowledge', {
          method: 'POST',
          body: JSON.stringify({
            fact: add.querySelector<HTMLTextAreaElement>('[name="fact"]')!.value,
            audience: add.querySelector<HTMLSelectElement>('[data-audience]')!.value,
          }),
        })
        toast('Fact added')
        await loadKnowledge()
      } catch (err) {
        toast((err as Error).message)
      }
    })
  }

  // ── Routing ──────────────────────────────────────────────────────────────
  async function route() {
    clearTimeout(pollTimer)
    clearTimeout(searchTimer)
    pastOpen.clear()
    viewer.close()
    const hash = location.hash.replace(/^#\/?/, '') || 'open'
    try {
      const pages: Record<string, () => Promise<void>> = {
        insights: loadInsights,
        articles: loadArticles,
        knowledge: loadKnowledge,
      }
      if (pages[hash]) {
        openId = null
        query = ''
        searchInput.value = ''
        markTab(hash)
        layout.hidden = true
        insights.hidden = false
        await pages[hash]()
        return
      }
      layout.hidden = false
      insights.hidden = true

      const searchMatch = hash.match(/^search\/(.+)$/)
      const ticketMatch = hash.match(/^t\/(\d+)$/)
      if (ticketMatch) {
        openId = Number(ticketMatch[1])
        layout.setAttribute('data-open', '')
      } else if (hash === 'new') {
        openId = null
        layout.setAttribute('data-open', '')
        renderNewTicket()
      } else if (searchMatch) {
        query = decodeURIComponent(searchMatch[1]).trim()
        // Not while they're typing: it would eat a trailing space.
        if (searchInput.value.trim() !== query) searchInput.value = query
        openId = null
        layout.removeAttribute('data-open')
        detail.innerHTML = '<p class="placeholder">Select a ticket.</p>'
      } else {
        query = ''
        searchInput.value = ''
        tab = ['open', 'answered', 'closed', 'all', 'outreach'].includes(hash) ? hash : 'open'
        openId = null
        layout.removeAttribute('data-open')
        detail.innerHTML = '<p class="placeholder">Select a ticket.</p>'
      }
      markTab(query ? '' : tab)
      await Promise.all([loadList(), openId ? loadTicket(openId) : null])
    } catch (err) {
      toast((err as Error).message)
    }
  }

  // ── Viewer: images and PDFs, over the page ───────────────────────────────
  let viewing: HTMLAnchorElement[] = []
  let viewIndex = 0

  function view(index: number) {
    viewIndex = (index + viewing.length) % viewing.length
    const link = viewing[viewIndex]
    const pdf = link.dataset.view === 'pdf'
    const media = document.createElement(pdf ? 'iframe' : 'img')
    media.src = link.href
    if (media instanceof HTMLImageElement) media.alt = link.dataset.name!
    else media.title = link.dataset.name!
    viewer.querySelector('[data-viewer-media]')!.replaceChildren(media)
    viewer.querySelector('[data-viewer-name]')!.textContent =
      link.dataset.name! + (viewing.length > 1 ? ` (${viewIndex + 1} of ${viewing.length})` : '')
    const download = viewer.querySelector<HTMLAnchorElement>('[data-viewer-download]')!
    download.href = link.href
    download.download = link.dataset.name!
    viewer.querySelectorAll<HTMLElement>('[data-viewer-step]').forEach((b) => (b.hidden = viewing.length < 2))
    if (!viewer.open) viewer.showModal()
  }

  detail.addEventListener('click', (e) => {
    const link = (e.target as Element).closest<HTMLAnchorElement>('[data-view]')
    // Cmd/Ctrl/Shift-click still opens a tab or window, as on any link.
    if (!link || e.metaKey || e.ctrlKey || e.shiftKey) return
    e.preventDefault()
    // Step through the files of the same ticket, not those of a past one shown beside it.
    const scope = link.closest('[data-past]') ?? detail
    viewing = [...scope.querySelectorAll<HTMLAnchorElement>('[data-view]')].filter(
      (a) => (a.closest('[data-past]') ?? detail) === scope,
    )
    view(viewing.indexOf(link))
  })
  viewer.addEventListener('click', (e) => {
    const target = e.target as Element
    const step = target.closest<HTMLElement>('[data-viewer-step]')
    if (step) view(viewIndex + Number(step.dataset.viewerStep))
    // A click on the dialog or its empty space, not on the media or the bar.
    else if (target === viewer || target.matches('[data-viewer-media]') || target.closest('[data-viewer-close]')) viewer.close()
  })
  viewer.addEventListener('keydown', (e) => {
    if (viewing.length < 2) return
    if (e.key === 'ArrowLeft') view(viewIndex - 1)
    if (e.key === 'ArrowRight') view(viewIndex + 1)
  })
  viewer.addEventListener('close', () => viewer.querySelector('[data-viewer-media]')!.replaceChildren())

  // ── Search ───────────────────────────────────────────────────────────────
  function runSearch() {
    clearTimeout(searchTimer)
    const next = searchInput.value.trim()
    if (next === query) return
    const refining = location.hash.startsWith('#/search/')
    query = next
    // Refining a search replaces it, so Back leaves the search instead of replaying each keystroke.
    if (refining) {
      history.replaceState(null, '', listHash())
      route()
    } else {
      location.hash = listHash()
    }
  }
  searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer)
    searchTimer = window.setTimeout(runSearch, 300)
  })
  searchForm.addEventListener('submit', (e) => {
    e.preventDefault()
    runSearch()
  })

  window.addEventListener('hashchange', route)
  route()
}
