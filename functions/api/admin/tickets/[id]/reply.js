/**
 * POST /api/admin/tickets/:id/reply — { body, close? }. Emails the reply to
 * the customer, records it on the thread, and marks the ticket answered (or
 * closed). This is the "Approve & send" button: nothing reaches a customer
 * without passing through here.
 *
 * Sent as multipart form data (body, close, and an `images` field per file)
 * when the agent attached images, otherwise as JSON.
 *
 * It also records how much of the AI draft survived, and when the reply
 * strayed from the draft, asks the AI what new facts it taught us.
 */
import { attachmentInserts, outgoingProblem, storeOutgoing } from '../../../../../server/attachments.js'
import { error, json, readJson, text } from '../../../../../server/http.js'
import { draftMatch, suggestFacts, USED_AS_IS } from '../../../../../server/learning.js'
import { replyToCustomer } from '../../../../../server/mail.js'
import { loadThread, loadTicket } from '../../../../../server/tickets.js'

async function readReply(request) {
  if (!request.headers.get('Content-Type')?.startsWith('multipart/form-data')) {
    return { ...(await readJson(request)), images: [] }
  }
  const form = await request.formData().catch(() => new FormData())
  return {
    body: form.get('body'),
    close: form.get('close') === 'true',
    images: form.getAll('images').filter((f) => typeof f !== 'string'),
  }
}

export async function onRequestPost({ request, env, params, data, waitUntil }) {
  const id = Number(params.id)
  const body = await readReply(request)
  const reply = text(body.body, 20000)
  if (!reply) return error(400, 'The reply is empty')
  const problem = outgoingProblem(body.images)
  if (problem) return error(400, problem)

  const ticket = await loadTicket(env.DB, id)
  if (!ticket) return error(404, 'No such ticket')
  // The customer message this reply answers, read before the reply joins the thread.
  const asked = (await loadThread(env.DB, id)).findLast((m) => m.direction === 'in')?.body ?? ticket.question

  let images = []
  try {
    images = await storeOutgoing(env, body.images)
    await replyToCustomer(env, ticket, reply, images)
  } catch (err) {
    // Not sent, so nothing will ever point at the stored copies.
    if (images.length) waitUntil(env.ATTACHMENTS.delete(images.map((a) => a.key)))
    console.error('reply failed', id, err)
    return error(502, `The email could not be sent: ${String(err?.message ?? err).slice(0, 200)}`)
  }

  const aiDraft = ticket.draft_original || null
  const match = aiDraft ? draftMatch(aiDraft, reply) : null
  const now = Date.now()
  const { id: messageId } = await env.DB.prepare(
    `INSERT INTO ticket_messages (ticket_id, direction, body, author, created_at, ai_draft, draft_match)
     VALUES (?, 'out', ?, ?, ?, ?, ?) RETURNING id`,
  )
    .bind(id, reply, data.admin, now, aiDraft, match)
    .first()
  await env.DB.batch([
    ...attachmentInserts(env.DB, id, messageId, images),
    // The sent draft is spent; the next one is generated on demand.
    env.DB.prepare(
      `UPDATE tickets SET status = ?, draft = NULL, draft_original = NULL, draft_notes = NULL, draft_status = 'ready',
       updated_at = ? WHERE id = ?`,
    ).bind(body.close ? 'closed' : 'answered', now, id),
  ])

  // A draft sent as is taught us nothing new.
  if (match === null || match < USED_AS_IS) waitUntil(suggestFacts(env, ticket, { asked, sent: reply, aiDraft }))

  return json({ ticket: await loadTicket(env.DB, id), thread: await loadThread(env.DB, id) })
}
