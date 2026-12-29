/**
 * Email for the support portal (support.heysilkai.com).
 *
 * Outbound: Pages Functions can't hold a `send_email` binding, so the site
 * calls `POST /send` here over a service binding. There is no public route,
 * so the site is the only caller.
 *
 * Inbound: Email Routing delivers mail for support@heysilkai.com to `email()`
 * below, which stores its attachments in R2 and hands the message to the
 * site's /api/inbound to become a ticket or a reply on one. If the site can't
 * take it, or an attachment couldn't be stored, the original is forwarded to
 * the team's inbox instead, so nothing sent to support@ is ever lost.
 */
import PostalMime from 'postal-mime'

/** Out-of-office replies, bounces and list mail must never open tickets, or confirmations would loop. */
function isAutomated(headers, from) {
  const autoSubmitted = (headers.get('Auto-Submitted') ?? 'no').toLowerCase()
  const precedence = (headers.get('Precedence') ?? '').toLowerCase()
  return (
    autoSubmitted !== 'no' ||
    ['bulk', 'junk', 'list', 'auto_reply'].includes(precedence) ||
    headers.has('X-Autoreply') ||
    headers.has('X-Autorespond') ||
    headers.has('List-Id') ||
    /^(mailer-daemon|postmaster|no-?reply)@/i.test(from)
  )
}

/** Larger files are left to the forwarded original; nobody screenshots 20 MB. */
const MAX_ATTACHMENT = 20 * 1024 * 1024

/**
 * Stores each attachment under inbound/<uuid>/<name>. Returns what was stored
 * and whether anything had to be skipped (too big, or the write failed).
 */
async function storeAttachments(env, attachments) {
  const stored = []
  let skipped = 0
  for (const a of attachments) {
    const size = a.content?.byteLength ?? 0
    if (!size || size > MAX_ATTACHMENT) {
      skipped++
      continue
    }
    const filename = (a.filename || 'attachment').replace(/[\\/\u0000-\u001f]/g, '_').slice(0, 200)
    const key = `inbound/${crypto.randomUUID()}/${filename}`
    const contentType = (a.mimeType || 'application/octet-stream').toLowerCase().slice(0, 100)
    try {
      await env.ATTACHMENTS.put(key, a.content, { httpMetadata: { contentType } })
      stored.push({ key, filename, contentType, size, inline: a.disposition === 'inline' })
    } catch (err) {
      console.error('attachment store failed', { filename, error: String(err) })
      skipped++
    }
  }
  return { stored, skipped }
}

async function forwardToTeam(message, env, reason) {
  console.log('forwarding to team inbox', { from: message.from, reason })
  await message.forward(env.FALLBACK_FORWARD)
}

/** The files for an outgoing email, read from R2. Throws if one is missing, so it is never sent without. */
function loadOutgoing(env, attachments = []) {
  return Promise.all(
    attachments.map(async ({ key, filename, contentType }) => {
      const object = await env.ATTACHMENTS.get(key)
      if (!object) throw new Error(`Attachment not found: ${filename}`)
      return { content: await object.arrayBuffer(), filename, type: contentType, disposition: 'attachment' }
    }),
  )
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url)
    if (request.method !== 'POST' || pathname !== '/send') {
      return new Response('Not found', { status: 404 })
    }

    const { from, to, replyTo, subject, text, html, headers, attachments } = await request.json()
    try {
      const result = await env.EMAIL.send({
        from,
        to,
        replyTo,
        subject,
        text,
        html,
        headers,
        attachments: attachments?.length ? await loadOutgoing(env, attachments) : undefined,
      })
      return Response.json({ messageId: result.messageId })
    } catch (err) {
      console.error('send failed', { to, subject, error: String(err) })
      return new Response(String(err?.message ?? err), { status: 502 })
    }
  },

  async email(message, env) {
    // Our own mail (alerts, confirmations) coming back around is not a ticket.
    if (message.from.toLowerCase().endsWith('@heysilkai.com')) return
    if (isAutomated(message.headers, message.from)) {
      console.log('ignoring automated mail', { from: message.from })
      return
    }

    // The raw stream can be read once; buffer it for parsing.
    const raw = await new Response(message.raw).arrayBuffer()
    const parsed = await PostalMime.parse(raw)
    const { stored, skipped } = await storeAttachments(env, parsed.attachments ?? [])

    let handled = false
    try {
      const res = await fetch(`${env.SITE_URL}/api/inbound`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.INBOUND_SECRET}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fromName: parsed.from?.name ?? '',
          fromEmail: parsed.from?.address ?? message.from,
          subject: parsed.subject ?? '',
          text: parsed.text ?? (parsed.html ?? '').replace(/<[^>]+>/g, ' '),
          inReplyTo: parsed.inReplyTo ?? '',
          references: parsed.references ?? '',
          attachments: stored,
        }),
      })
      handled = res.ok
      console.log('inbound handed to site', { status: res.status, result: await res.text() })
    } catch (err) {
      console.error('inbound hand-off failed', String(err))
    }

    if (!handled) await forwardToTeam(message, env, 'site did not accept it')
    // Only what the portal couldn't keep needs the original.
    else if (skipped) await forwardToTeam(message, env, `${skipped} attachment(s) not stored`)
  },
}
