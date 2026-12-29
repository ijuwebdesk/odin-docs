/** Tickets: creation, customer replies, reads, and the AI draft. Shared by every route. */
import { attachmentInserts, attachmentParts, loadAttachments } from './attachments.js'
import { confirmToCustomer, notifyCustomerReply, notifyNewTicket } from './mail.js'
import { loadExamples, loadFacts, loadPlaybook } from './learning.js'
import { complete, DEFAULT_DRAFT_MODEL } from './openrouter.js'
import { draftMessages, splitDraft } from './prompts.js'
import { triage } from './triage.js'

/**
 * Opens a ticket from the web form, an email, or the admin, then in the
 * background confirms to the customer, alerts the team, and drafts a reply.
 * The admin skips the alert (they made the ticket) and may skip the confirmation.
 *
 * Tickets from outside are triaged first (server/triage.js). Outreach is
 * filed in its own folder and none of the rest happens: no confirmation, no
 * alert, no draft.
 */
export async function createTicket(
  env,
  waitUntil,
  { name, email, subject, question, conversationId = null, attachments = [] },
  { confirm = true, alert = true, sort = true } = {},
) {
  const db = env.DB
  const now = Date.now()
  const { id } = await db
    .prepare(
      `INSERT INTO tickets (name, email, subject, question, conversation_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .bind(name, email, subject, question, conversationId, now, now)
    .first()
  const follow = attachmentInserts(db, id, null, attachments)
  if (conversationId) {
    follow.push(db.prepare('UPDATE conversations SET ticket_id = ? WHERE id = ?').bind(id, conversationId))
  }
  if (follow.length) await db.batch(follow)

  waitUntil(
    (async () => {
      const ticket = await loadTicket(db, id)
      if (sort) {
        const { outreach, reason } = await triage(env, ticket)
        if (outreach) {
          await fileAsOutreach(db, id, reason)
          return
        }
      }
      // Emails first: they matter more than the draft and finish quickly.
      const outcomes = await Promise.allSettled([
        confirm ? confirmToCustomer(env, ticket) : null,
        alert ? notifyNewTicket(env, ticket) : null,
      ])
      for (const o of outcomes) if (o.status === 'rejected') console.error('ticket email failed', id, o.reason)
      const [confirmation] = outcomes
      if (confirmation.status === 'fulfilled' && confirmation.value?.messageId) {
        await db
          .prepare('UPDATE tickets SET thread_message_id = ? WHERE id = ?')
          .bind(confirmation.value.messageId, id)
          .run()
      }
      await generateDraft(env, id)
    })(),
  )
  return id
}

/** Moves a ticket to the Outreach folder, with no draft, saying why on the ticket. */
export function fileAsOutreach(db, id, reason = '') {
  const why = reason ? ` (${reason.replace(/\.$/, '')})` : ''
  return db
    .prepare(
      `UPDATE tickets SET status = 'outreach', draft = NULL, draft_original = NULL, draft_status = 'skipped',
       draft_notes = ?, draft_updated_at = ?, updated_at = ? WHERE id = ?`,
    )
    .bind(
      `Filed as outreach${why}. No AI draft was written. If this is a real customer, click "Not outreach".`,
      Date.now(),
      Date.now(),
      id,
    )
    .run()
}

/**
 * Records a customer's emailed reply, reopens the ticket, alerts the team, and redrafts.
 * A reply to outreach is only recorded: it stays in the Outreach folder, unannounced.
 */
export async function addCustomerReply(env, waitUntil, ticket, body, attachments = []) {
  const db = env.DB
  const now = Date.now()
  const { id: messageId } = await db
    .prepare(
      "INSERT INTO ticket_messages (ticket_id, direction, body, author, created_at) VALUES (?, 'in', ?, ?, ?) RETURNING id",
    )
    .bind(ticket.id, body, ticket.email, now)
    .first()
  const outreach = ticket.status === 'outreach'
  await db.batch([
    ...attachmentInserts(db, ticket.id, messageId, attachments),
    db
      .prepare('UPDATE tickets SET status = ?, updated_at = ? WHERE id = ?')
      .bind(outreach ? 'outreach' : 'open', now, ticket.id),
  ])
  if (outreach) return
  waitUntil(
    Promise.allSettled([notifyCustomerReply(env, ticket, body), generateDraft(env, ticket.id)]).then((outcomes) => {
      for (const o of outcomes) if (o.status === 'rejected') console.error('reply handling failed', ticket.id, o.reason)
    }),
  )
}

export async function loadTicket(db, id) {
  return db.prepare('SELECT * FROM tickets WHERE id = ?').bind(id).first()
}

export async function loadTranscript(db, conversationId) {
  if (!conversationId) return []
  const { results } = await db
    .prepare('SELECT role, content, created_at FROM chat_messages WHERE conversation_id = ? ORDER BY id')
    .bind(conversationId)
    .all()
  return results
}

export async function loadThread(db, ticketId) {
  const { results } = await db
    .prepare('SELECT id, direction, body, author, created_at FROM ticket_messages WHERE ticket_id = ? ORDER BY id')
    .bind(ticketId)
    .all()
  return results
}

/**
 * Writes a fresh AI draft onto the ticket. Never throws: a failure is
 * recorded as draft_status 'failed' so the admin can see it and regenerate.
 */
export async function generateDraft(env, ticketId, note = '') {
  const db = env.DB
  const now = Date.now()
  await db
    .prepare("UPDATE tickets SET draft_status = 'pending', draft_updated_at = ? WHERE id = ?")
    .bind(now, ticketId)
    .run()

  try {
    const ticket = await loadTicket(db, ticketId)
    const [transcript, thread, playbook, facts, examples, files] = await Promise.all([
      loadTranscript(db, ticket.conversation_id),
      loadThread(db, ticketId),
      loadPlaybook(db),
      loadFacts(db),
      loadExamples(db, ticketId),
      loadAttachments(db, ticketId),
    ])
    // The prompt presents these as the customer's, so leave out images we sent.
    const stored = files.filter((a) => !a.r2_key.startsWith('outbound/'))
    // Names only: what the AI is told when it can't be shown the files themselves.
    const namesOnly = {
      parts: [],
      inventory: stored.map((a) => `${a.filename} (could not be shown to you; the agent can open it)`),
      hasPdf: false,
    }
    const draftWith = (attachments) =>
      complete(env, {
        model: env.DRAFT_MODEL ?? DEFAULT_DRAFT_MODEL,
        messages: draftMessages({ ticket, transcript, thread, note, playbook, facts, examples, attachments }),
        // PDFs are turned into text by OpenRouter before the model sees them.
        plugins: attachments.hasPdf ? [{ id: 'file-parser', pdf: { engine: 'pdf-text' } }] : undefined,
        maxTokens: 4000,
      })

    let result
    let attachmentProblem = ''
    const attachments = await attachmentParts(env, stored).catch((err) => {
      attachmentProblem = String(err?.message ?? err)
      return namesOnly
    })
    try {
      result = await draftWith(attachments)
    } catch (err) {
      // An attachment the provider can't fetch or read shouldn't cost the whole draft.
      if (!attachments.parts.length) throw err
      attachmentProblem = String(err?.message ?? err)
      result = await draftWith(namesOnly)
    }
    let { draft, notes } = splitDraft(result.text)
    if (!draft) throw new Error('The model returned an empty draft')
    if (attachmentProblem) {
      notes = `- The AI couldn't read the attachments (${attachmentProblem.slice(0, 200)}); open them yourself.\n${notes}`
    }

    await db
      .prepare(
        `UPDATE tickets SET draft = ?, draft_original = ?, draft_notes = ?, draft_status = 'ready', draft_model = ?,
         draft_updated_at = ? WHERE id = ?`,
      )
      .bind(draft, draft, notes, result.model, Date.now(), ticketId)
      .run()
  } catch (err) {
    console.error('draft failed', ticketId, err)
    await db
      .prepare("UPDATE tickets SET draft_status = 'failed', draft_notes = ?, draft_updated_at = ? WHERE id = ?")
      .bind(`Draft failed: ${String(err?.message ?? err).slice(0, 300)}`, Date.now(), ticketId)
      .run()
  }
}
