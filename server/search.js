/** Ticket search for the admin inbox, and a customer's other tickets. */

const MAX_WORDS = 8
const SNIPPET = 140

/** SQLite's lower() only folds A-Z, so fold the same letters here or accented words would never match. */
const fold = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase())

/** The words to look for. "#1001" means the ticket number. */
export function searchWords(query) {
  const words = fold(query)
    .split(/\s+/)
    .map((w) => w.replace(/^#(?=\d)/, ''))
    .filter(Boolean)
  return [...new Set(words)].slice(0, MAX_WORDS)
}

/**
 * Tickets in any folder that contain every word, each in the ticket number,
 * customer, subject, question or any message. An exact ticket number comes
 * first, then the most recently active.
 *
 * instr() rather than LIKE: D1 caps LIKE patterns at 50 bytes, which a pasted
 * email address can exceed, and % and _ need no escaping.
 */
export async function searchTickets(db, query) {
  const words = searchWords(query)
  if (!words.length) return []
  const exact = Number(query.trim().match(/^(?:silk-|#)?(\d{1,15})$/i)?.[1] ?? 0)

  const inMessage = (i) => `instr(lower(m.body), ?${i + 1}) > 0`
  const everyWord = words.map(
    (_, i) => `(instr(lower('silk-' || t.id || ' ' || t.name || ' ' || t.email || ' ' || t.subject), ?${i + 1}) > 0
      OR instr(lower(t.question), ?${i + 1}) > 0
      OR EXISTS (SELECT 1 FROM ticket_messages m WHERE m.ticket_id = t.id AND ${inMessage(i)}))`,
  )
  const { results } = await db
    .prepare(
      `SELECT t.id, t.name, t.email, t.subject, t.status, t.draft_status, t.draft_updated_at, t.created_at, t.updated_at,
         t.draft IS NOT NULL AND t.draft != '' AS draft, t.question,
         (SELECT m.body FROM ticket_messages m WHERE m.ticket_id = t.id AND (${words.map((_, i) => inMessage(i)).join(' OR ')})
          ORDER BY m.id DESC LIMIT 1) AS message
       FROM tickets t WHERE ${everyWord.join(' AND ')}
       ORDER BY t.id = ?${words.length + 1} DESC, t.updated_at DESC LIMIT 200`,
    )
    .bind(...words, exact)
    .all()

  return results.map(({ question, message, ...t }) => ({
    ...t,
    snippet: snippet(question, words) || snippet(message ?? '', words),
  }))
}

/** The text around the first matching word, or '' if none of them is in it. */
function snippet(body, words) {
  const flat = body.replace(/\s+/g, ' ').trim()
  const folded = fold(flat)
  const hits = words.map((w) => folded.indexOf(w)).filter((i) => i !== -1)
  if (!hits.length) return ''
  const start = Math.max(0, Math.min(...hits) - 40)
  const end = start + SNIPPET
  return `${start ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`
}

/** Every other ticket from the same address, newest first. Addresses are stored lowercase. */
export async function loadCustomerHistory(db, { id, email }) {
  const { results } = await db
    .prepare(
      `SELECT id, subject, status, created_at, updated_at FROM tickets
       WHERE email = ? AND id != ? ORDER BY created_at DESC, id DESC`,
    )
    .bind(email, id)
    .all()
  return results
}
