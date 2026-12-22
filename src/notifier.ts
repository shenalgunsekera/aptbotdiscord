import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder,
  type Client, type TextBasedChannel,
} from 'discord.js';
import { db } from './db.js';
import { money } from './words.js';
import type { Notification } from './core/index.js';

/**
 * Drains the SHARED notification outbox — but only the rows tagged
 * platform='discord' (see d0001). Player rows go to that player's ticket channel
 * (discord_players.ticket_channel_id); admin rows go to config.discord_admin_channel_id.
 *
 * Same atomic-lease pattern as the Telegram bot so a restart or an overlapping
 * tick can never send a row twice.
 */
export class Notifier {
  private timer?: NodeJS.Timeout;
  constructor(private client: Client, private pollMs = 3000) {}

  start(): void {
    const loop = async () => {
      try { await this.tick(); } catch (e) { console.error('[notify] tick failed:', e); }
      this.timer = setTimeout(loop, this.pollMs);
    };
    void loop();
  }
  stop(): void { if (this.timer) clearTimeout(this.timer); }

  async tick(): Promise<number> {
    const sql = db();
    const [cfg] = await sql<{ discord_admin_channel_id: string | null; discord_payments_channel_id: string | null; discord_escalation_channel_id: string | null; discord_crypto_cashout_channel_id: string | null }[]>`
      select discord_admin_channel_id, discord_payments_channel_id, discord_escalation_channel_id, discord_crypto_cashout_channel_id from config where id`;

    const rows = await sql<Notification[]>`
      with c as (
        select id from notifications
         where platform = 'discord' and status = 'pending' and send_after <= now()
         -- Announcements queue BEHIND real messages, so a blast never delays a payment.
         order by (kind = 'announcement'), id limit 15 for update skip locked
      )
      update notifications n set send_after = now() + interval '90 seconds'
        from c where n.id = c.id
      returning n.*`;
    if (rows.length === 0) return 0;

    const chans = await sql<{ id: number; channel: string | null }[]>`
      select n.id, dp.ticket_channel_id as channel from notifications n
        left join discord_players dp on dp.player_id = n.player_id
       where n.id = any(${sql.array(rows.map((r) => Number(r.id)))}::bigint[])`;
    const chanFor = new Map(chans.map((c) => [Number(c.id), c.channel]));

    let sent = 0;
    for (const n of rows) {
      // Escalation posts go ONLY to the escalation channel; money-in to the
      // payments channel; everything else to the admin channel.
      const channelId = n.audience === 'admins'
        ? (n.kind === 'escalation.item'
            ? cfg?.discord_escalation_channel_id
            : ((n.kind === 'payment.detected' ? cfg?.discord_payments_channel_id
                // A crypto cash-out to pay goes to its own channel when one is set (0127).
                : n.kind === 'withdraw.needs_payout' && (n.payload as any)?.crypto ? cfg?.discord_crypto_cashout_channel_id
                : null) ?? cfg?.discord_admin_channel_id))
        : chanFor.get(Number(n.id));
      const rendered = render(n);
      if (!channelId || !rendered) { await sql`update notifications set status='skipped' where id=${n.id}`; continue; }
      try {
        const ch = await this.client.channels.fetch(channelId);
        if (!ch || !ch.isTextBased() || !('send' in ch)) throw new Error('not a sendable channel');
        const sentMsg = await (ch as TextBasedChannel & { send: Function }).send(rendered);
        await sql`update notifications set status='sent', sent_at=now(),
                  sent_chat_id=${String(channelId)}, sent_message_id=${sentMsg?.id ?? null} where id=${n.id}`;
        sent++;
      } catch (err) {
        const desc = String((err as Error)?.message ?? err);
        const giveUp = /Unknown Channel|Missing Access|Missing Permissions/i.test(desc) || n.attempts >= 4;
        await sql`update notifications set status=${giveUp ? 'failed' : 'pending'}, attempts=${n.attempts + 1},
                  last_error=${desc.slice(0, 300)}, send_after=now()+interval '2 minutes' where id=${n.id}`;
      }
    }
    return sent;
  }
}

interface Rendered {
  content?: string; embeds?: EmbedBuilder[]; components?: ActionRowBuilder<ButtonBuilder>[];
  allowedMentions?: { parse: [] };
}

/** Announcement (0123) → Discord message. The panel's markup (**bold**, _italic_,
 *  __underline__, ~~strike~~, ||spoiler||, [text](url)) is native Discord markdown,
 *  so it passes through. Images become embeds (≤4 share a URL so Discord shows them
 *  as one gallery); buttons are link buttons; a reel link is left bare so Discord
 *  previews it. Mentions are disabled — an announcement can never @everyone. */
function renderAnnouncement(p: Record<string, any>): Rendered {
  const isUrl = (u: unknown): u is string => typeof u === 'string' && /^https?:\/\/\S+/.test(u);
  const preview = p.preview !== false;
  const reel = isUrl(p.reel) ? p.reel : null;
  let body = String(p.body ?? '');
  // Previews off: wrap bare links in <…> so Discord doesn't unfurl them.
  if (!preview) body = body.replace(/(^|[^(<])(https?:\/\/[^\s)>]+)/g, '$1<$2>');
  const parts = [
    p.test ? '🧪 _Test preview — only the admin channel sees this._' : '',
    p.title ? `## ${String(p.title).trim()}` : '',
    body.trim(),
    reel && preview ? reel : '',
  ].filter(Boolean);
  const content = parts.join('\n').slice(0, 2000);

  const images = (Array.isArray(p.images) ? p.images : []).filter(isUrl).slice(0, 10);
  const shared = images.length > 1 && images.length <= 4 ? images[0] : null;   // gallery grouping
  const embeds = images.map((u: string) => {
    const e = new EmbedBuilder().setImage(u).setColor(0xe1306c);
    return shared ? e.setURL(shared) : e;
  });

  const links: { label: string; url: string }[] = [
    ...(reel ? [{ label: '▶️ Watch the reel', url: reel }] : []),
    ...(Array.isArray(p.buttons) ? p.buttons : [])
      .filter((b: any) => b && String(b.label ?? '').trim() && isUrl(b.url))
      .map((b: any) => ({ label: String(b.label).trim().slice(0, 80), url: String(b.url) })),
  ].slice(0, 25);
  const components: ActionRowBuilder<ButtonBuilder>[] = [];
  for (let i = 0; i < links.length; i += 5) {
    components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(
      ...links.slice(i, i + 5).map((l) => new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(l.label).setURL(l.url))));
  }
  return {
    ...(content ? { content } : {}),
    ...(embeds.length ? { embeds } : {}),
    ...(components.length ? { components } : {}),
    allowedMentions: { parse: [] },
  };
}
const btn = (label: string, id: string, style = ButtonStyle.Success) =>
  new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);
const row = (...b: ButtonBuilder[]) => [new ActionRowBuilder<ButtonBuilder>().addComponents(...b)];
const imgEmbeds = (urls: string[]) => urls.filter(Boolean).slice(0, 4).map((u) => new EmbedBuilder().setImage(u));

/** Edit an already-delivered admin card in place (so a cancellation updates the
 *  Claim card instead of posting a new message). Uses the channel + message id the
 *  notifier recorded when it delivered the card. Best-effort. */
export async function editDiscordCard(
  client: Client, refType: string, refId: string, content: string,
  components: ActionRowBuilder<ButtonBuilder>[] = [], kind?: string,
): Promise<boolean> {
  const sql = db();
  const [n] = await sql<{ sent_chat_id: string | null; sent_message_id: string | null }[]>`
    select sent_chat_id, sent_message_id from notifications
     where ref_type = ${refType} and ref_id = ${refId}::uuid and platform = 'discord'
       ${kind ? sql`and kind = ${kind}` : sql``}
       and status = 'sent' and sent_message_id is not null order by id desc limit 1`;
  if (!n?.sent_chat_id || !n.sent_message_id) return false;
  try {
    const ch = await client.channels.fetch(n.sent_chat_id);
    if (!ch || !ch.isTextBased() || !('messages' in ch)) return false;
    const msg = await (ch as { messages: { fetch: (id: string) => Promise<{ edit: (o: unknown) => Promise<unknown> }> } }).messages.fetch(n.sent_message_id);
    await msg.edit({ content, components });
    return true;
  } catch { return false; }
}

/** Notification → Discord message. Ported from the Telegram renderer; Telegram
 *  `*bold*` becomes Discord `**bold**`, buttons become components. */
export function render(n: Notification): Rendered | null {
  const p = n.payload as Record<string, any>;
  const m = (v: unknown, c?: unknown) => money(Number(v ?? 0), String(c ?? 'USD'));

  switch (n.kind) {
    // ── Staff-attention (escalation) feed ── pre-rendered by the sweep; just print
    // it. Convert Telegram *bold* to Discord **bold** (the text is shared). No buttons.
    case 'escalation.item':
    // Two accounts cashing out to one tag (0129) — same pre-rendered text.
    case 'fraud.shared_tag':
      return { content: String(p.text ?? '').replace(/\*(.+?)\*/g, '**$1**') };

    // ── Announcement to every player (and the admin channel for a test) ──
    case 'announcement':
      return renderAnnouncement(p);

    // ── Player-facing ──
    case 'fill.receipt_payee':
    case 'fill.confirm_request':
      return { content: `💰 **A payment of ${m(p.amount, p.currency)} is on the way to you.** We'll confirm it and let you know.` };
    case 'fill.released':
      return { content: `✅ **${m(p.credit, p.currency)} is on its way to your table.**` };
    case 'fill.settled': {
      // Show the payee the proof they were paid: the screenshot(s) the payer
      // uploaded. Discord renders public image urls (a telegram file_id can't be).
      const urls: string[] = (Array.isArray(p.urls) ? p.urls : []).filter((u: string) => u && String(u).startsWith('http'));
      // total = whole cash-out, remaining = still to be sent (0102 payload); older
      // outbox rows lack them → fall back to the previous wording.
      const head = p.total != null && p.remaining != null
        ? (Number(p.remaining) > 0
            ? `✅ **${m(p.amount, p.currency)} has been sent.** ${m(p.remaining, p.currency)}/${m(p.total, p.currency)} to be sent.`
            : `✅ **${m(p.amount, p.currency)} has been sent — your cash-out is complete.** 🎉`)
        : `✅ **${m(p.amount, p.currency)} — that part of your cash-out is done.**`;
      return {
        content: head + (urls.length ? `\nHere ${urls.length > 1 ? 'are the screenshots' : 'is the screenshot'} of your payment.` : ''),
        ...(urls.length ? { embeds: imgEmbeds(urls) } : {}),
      };
    }
    case 'fill.reversed':
      return { content: `↩️ **A ${m(p.amount, p.currency)} payment on your cash-out was reversed** — it didn't clear, so it's back on your balance.` +
        (Number(p.remaining) > 0 ? ` ${m(p.remaining, p.currency)}/${m(p.total, p.currency)} still to be sent.` : '') };
    case 'fill.lock_expired':
      return { content: `⏱ **Time's up on your ${m(p.amount, p.currency)} deposit.** No payment arrived in time, so it was cancelled. Start again with \`/deposit\` to try once more. If you already sent it, message us with \`/support\`.` };
    case 'deposit.discarded':
      return { content: `❌ **Your ${m(p.amount, p.currency)} payment couldn't be verified** and was discarded.\nIf you did send it, message us with \`/support\`. Otherwise you can start again with \`/deposit\`.` };
    case 'withdraw.queued':
      return {
        content: p.short
          ? `🎰 **${m(p.amount, p.currency)} in chips have been claimed** — that's what was on your table of the ${m(p.requested, p.currency)} you asked for.`
          : `🎰 **${m(p.amount, p.currency)} in chips have been claimed.**`,
      };
    case 'withdraw.completed':
      return { content: `🎉 **Cash-out complete!** ${m(p.amount, p.currency)} — all done.` };
    case 'withdraw.topup_applied':
      return { content: `➕ **${m(p.added, p.currency)} added to your cash-out** — you now have **${m(p.to_pay ?? p.new_total, p.currency)}** still to be paid.\nYou kept your place in line.` };
    case 'withdraw.topup_none':
      return { content: `We couldn't add to your cash-out — there was nothing extra to take off your table right now. Nothing changed.` };
    case 'withdraw.cancelled':
      return { content: `Your cash-out was cancelled and everything's back where it was.` };
    case 'withdraw.cancel_undone':
      return { content: `↩️ **Your cash-out is back on.** ${m(p.amount, p.currency)} is back in the queue at its original place` +
        (Number(p.total) !== Number(p.amount) ? ` — ${m(p.total, p.currency)} waiting in total` : '') + '. You\'ll be paid as normal.' };
    case 'withdraw.cancel_confirmed':
      return { content: `✅ **Cancellation confirmed.** ${m(p.amount, p.currency)} has been put back on your table.` };
    case 'withdraw.paid': {
      // Up to two receipts (new `receipts` array), falling back to the single one.
      const imgs: string[] = (Array.isArray(p.receipts) && p.receipts.length ? p.receipts : (p.receipt ? [p.receipt] : []))
        .filter((u: unknown) => typeof u === 'string' && u.startsWith('http'));
      return {
        content: `💸 **You've been paid ${m(p.amount, p.currency)}!**` + (p.payment_ref ? `\nReference: \`${p.payment_ref}\`` : ''),
        ...(imgs.length ? { embeds: imgEmbeds(imgs) } : {}),
      };
    }
    case 'withdraw.reduced_player':
      return { content: `➖ **${m(p.back, p.currency)}** is coming back to your table. Your cash-out is now **${m(p.new_total, p.currency)}**.` };
    case 'withdraw.adjusted_player':
      return {
        content: Number(p.delta) > 0
          ? `➕ **${m(Number(p.delta), p.currency)}** was added to your cash-out — it's now **${m(p.new_total, p.currency)}**.` + (p.reason ? `\n_${p.reason}_` : '')
          : `➖ **${m(-Number(p.delta), p.currency)}** was taken off your cash-out — it's now **${m(p.new_total, p.currency)}**.` + (p.reason ? `\n_${p.reason}_` : ''),
      };
    case 'value.added':
      return { content: `🎰 **${m(p.delta, p.currency)} added to your account!**` };
    case 'value.taken':
      return { content: `📤 **${m(-Number(p.delta), p.currency)} taken off your table.**` };
    case 'player.linked':
      return { content: `Your ${p.platform} account (${p.uid}) is confirmed.` };
    case 'player.status_changed':
      return { content: p.status === 'active' ? `✅ Your account is active again.` : `Your account is now **${p.status}**.` + (p.reason ? `\n${p.reason}` : '') };

    // ── Admin channel ──
    case 'player.registered':
      return { content: `👤 **New player** — ${p.name ?? p.username ?? p.discord_id ?? 'unknown'}\nWaiting to add their account.` };
    case 'player.claim':
      return {
        content: `👤 **${p.name}** wants to link ${p.platform}: \`${p.uid_claimed}\`` +
          (p.username ? `\nUsername: \`${p.username}\`` : '') + `\nCheck the ID, then approve.`,
        components: p.pp_id ? row(btn('✅ Approve', `pl:approve:${p.pp_id}`)) : undefined,
      };
    case 'player.needs_club':
      return { content: `📍 **${p.name}** (${p.platform} ${p.uid}) is approved but not assigned to a club yet.` };
    case 'loader.work': {
      const load = Number(p.delta) > 0;
      const reload = p.reason === 'withdraw.cancel_reload';
      const topup = p.reason === 'withdraw.topup';
      // account, then [platform · club] together in the bracket — same as verify.
      const tag = p.platform ? ` [${p.platform}${p.club ? ` · ${p.club}` : ''}]` : '';
      const who = `${p.account ?? p.player_name}${tag}`;
      return {
        content: reload
          ? `↩️ **Player cancelled a cash-out — re-load ${m(Math.abs(Number(p.delta)), p.currency)}**\n` +
            `Player: **${who}**\nID: \`${p.platform_uid}\`\n\nPut it back on their table, then mark done.`
          : topup
          ? `➕ **Adding to a cash-out — take ${m(Math.abs(Number(p.delta)), p.currency)} off**\n` +
            `Player: **${who}**\nID: \`${p.platform_uid}\`\n\nThey're adding to a cash-out already in the queue. Take it off, then mark done.`
          : `🎰 **${load ? 'ADD' : 'TAKE OFF'} ${m(Math.abs(Number(p.delta)), p.currency)}**\n` +
            `Player: **${who}**\nID: \`${p.platform_uid}\`\nReason: ${p.reason}`,
        components: reload
          ? row(btn('✋ Claim', `lo:claim:${n.ref_id}`, ButtonStyle.Primary), btn('↩️ Back to queue (keep cash-out)', `lo:keep:${n.ref_id}`, ButtonStyle.Secondary))
          : row(btn('✋ Claim', `lo:claim:${n.ref_id}`, ButtonStyle.Primary)),
      };
    }
    case 'fill.club_review':
    case 'fill.needs_review':
      return {
        content: `🏦 **Money to verify** (${p.method})\n${m(p.amount, p.currency)}${p.payment_ref ? ` — ref \`${p.payment_ref}\`` : ''}\nCheck it landed, then Verify — or Discard if it didn't.`,
        components: row(btn('✅ Verify', `fv:verify:${n.ref_id}`), btn('🗑 Discard', `fv:discard:${n.ref_id}`, ButtonStyle.Danger)),
      };
    case 'fill.receipt_admin': {
      const urls: string[] = (Array.isArray(p.urls) ? p.urls : [p.url]).filter((u: string) => u && !String(u).startsWith('telegram:'));
      const who = p.from_name ?? p.name;
      const tag = p.platform ? ` [${p.platform}${p.club ? ' · ' + p.club : ''}]` : '';
      return {
        content: `🏦 **Payment to verify — receipt${urls.length > 1 ? 's' : ''} attached**\n` +
          `${who ? `From: **${who}**${tag}\n` : ''}Amount: **${m(p.amount, p.currency)}** (${p.method})` +
          (p.payout_handle ? `\nTo: \`${p.payout_handle}\`` : '') +
          (p.payout_name ? `\nName: **${p.payout_name}**` : '') +
          (p.payment_ref ? `\nReference: \`${p.payment_ref}\`` : '') + `\nCheck it landed, then Verify — or Discard if it didn't.`,
        embeds: imgEmbeds(urls),
        components: row(btn('✅ Verify', `fv:verify:${p.fill_id}`), btn('🗑 Discard', `fv:discard:${p.fill_id}`, ButtonStyle.Danger)),
      };
    }
    case 'payment.detected': {
      const src = p.source === 'paypal' ? 'PayPal'
        : p.source === 'cashapp' ? 'Cash App'
        : p.source === 'venmo' ? 'Venmo'
        : p.source === 'zelle' ? 'Zelle'
        : (p.method || (p.source === 'stripe' ? 'Card' : 'crypto'));
      const who = p.name || 'someone';
      const amt = m(p.amount, p.currency);
      if (p.kind === 'request' || p.request)
        return { content: `📨 **${who}** requested **${amt}** via **${src}**` };
      if (p.kind === 'cancel')
        return { content: `🚫 **${who}** canceled their **${amt}** **${src}** request` };
      if (p.kind === 'sent')
        return { content: `📤 You sent **${amt}** to **${who}** via **${src}**` };
      const approx = p.approx ? '≈ ' : '';
      return { content: `💸 Payment of ${approx}**${amt}** sent by **${who}** via **${src}**` };
    }
    case 'stripe.claim':
      // Same shape as a P2P/club receipt: Verify or Discard. The amount is on file
      // (the player's, or the webhook's), so Verify is one tap.
      return {
        content: `🍎 **Card / Apple Pay receipt — from ${p.name ?? 'a player'}**\n` +
          (p.amount ? `Amount: **${m(p.amount, p.currency)}**\n` : '') +
          `Check it landed, then Verify — or Discard if it didn't.`,
        embeds: imgEmbeds([p.url].filter(Boolean)),
        components: row(
          btn(p.amount ? `✅ Verify & Credit ${m(p.amount, p.currency)}` : '✅ Verify', `st:ok:${p.claim_id}`),
          btn('🗑 Discard', `st:discard:${p.claim_id}`, ButtonStyle.Danger),
        ),
      };
    case 'withdraw.retracted':
      return { content: `↩️ **Cash-out cancelled by ${p.name ?? 'a player'}** — **${m(p.amount, p.currency)}** had already come off their table; **re-load it** to reimburse.` };
    case 'withdraw.reduced':
      return { content: `➖ **Cash-out lowered by ${p.name ?? 'a player'}** — they took **${m(p.amount, p.currency)}** back (now ${m(p.new_total, p.currency)}). **Re-load ${m(p.amount, p.currency)}**.` };
    case 'withdraw.adjusted':
      return { content: `✏️ **Cash-out adjusted for ${p.name ?? 'a player'}** — ${Number(p.delta) > 0 ? 'added' : 'removed'} **${m(Math.abs(Number(p.delta)), p.currency)}** (now ${m(p.new_total, p.currency)}).` + (p.reason ? `\n_Reason: ${p.reason}_` : '') };
    case 'sportsbook.create':
      return {
        content: `🆕 **Create a Sportsbook account**\nFor: **${p.name}**\nUsername: \`${p.username}\`\nPassword: \`${p.password}\`\nCreate it, then tap below.`,
        components: row(btn('✅ Account created', `sb:made:${p.player_id}`)),
      };
    case 'withdraw.needs_payout': {
      // Who to pay, on the platform they play — same account/club the loader card
      // shows, so an admin can tie the payout to the right player at a glance.
      const acct = p.account ? `Account: **${p.account}**${p.platform ? ` [${p.platform}]` : ''}\n` : '';
      const club = p.club ? `Club: ${p.club}\n` : '';
      // How the admin settles it — set per method in the panel (company-settled
      // only). Unset → the old name-based default (PayPal = request, else admin-pays).
      const requestFlow = p.payout_mode ? p.payout_mode === 'request'
        : String(p.method).toLowerCase().includes('paypal');
      return requestFlow
        ? { content: `💸 **${p.method} cash-out — approve a request**\nFrom: **${p.name}**\n${acct}${club}Amount: **${m(p.amount, p.currency)}**\nApprove & pay their money request, then tap below.`, components: row(btn('✅ I paid it', `wd:pay:${p.withdraw_id}`)) }
        : { content: (p.small ? `🔹 **Small cash-out — pay it directly.** Under the ${m(p.min, p.currency)} minimum, so no depositor will match it.\n` : '') + `💸 **Cash-out to pay** (${p.method})\n${p.name ? 'To: **' + p.name + '**\n' : ''}${acct}${club}Amount: **${m(p.amount, p.currency)}**\nSend to: \`${p.handle}\` _(tap to copy)_\nPay it, then tap below.`, components: row(btn('✅ I paid it', `wd:pay:${p.withdraw_id}`)) };
    }
    case 'crypto.detection_down':
      return { content: `🚨 **Crypto auto-detection is OFF** for: ${(Array.isArray(p.methods) ? p.methods : []).join(', ') || 'some coins'}.\n` +
        `The chain API key (\`ETHERSCAN_API_KEY\`) isn't set, so incoming USDC / USDT / ETH won't be picked up automatically. ` +
        `Set it in the panel's Vercel env to switch detection back on. Until then, verify those deposits by hand.` };
    case 'loader.delivery_failed':
      return { content: `⚠️ **Couldn't add value** to ${p.player_name} (\`${p.platform_uid}\`) — ${m(p.delta, p.currency)}\n_${p.reason}_ — needs a human.` };
    case 'loader.failed_player':
      return {
        content: Number(p.delta) > 0
          ? `⚠️ **We couldn't put ${m(Math.abs(Number(p.delta)), p.currency)} back on your table.**\n_${p.reason}_\nYour money is safe in your balance — an admin is sorting it out.`
          : `⚠️ **We couldn't complete your cash-out.**\n_${p.reason}_\nNothing was taken off your table. Please try again or message us.`,
      };
    default:
      return null;
  }
}
