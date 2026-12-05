/**
 * forward-lead — kit lead-form handler (no Netlify mail involved).
 *
 * Receives POSTs from the kit checklist/contact forms, then uses the
 * Fastmail JMAP API to:
 *   1. notify hello@<site-domain> about the new lead, and
 *   2. deliver the lead magnet (checklist link) to the lead.
 *
 * Required env var: FASTMAIL_TOKEN — a Fastmail API token with mail scope.
 * The sending identity is derived from the request Host header, so the
 * same file deploys unchanged to all four kit sites.
 */

const KITS = {
  'beforethestormkit.com': {
    name: 'Before the Storm Kit',
    checklist: 'https://beforethestormkit.com/free-checklist/',
    checklistLabel: 'the 30-minute storm checklist',
  },
  'beforefirekit.com': {
    name: 'Before the Fire Kit',
    checklist: 'https://beforefirekit.com/downloads/30-minute-before-the-fire-checklist/',
    checklistLabel: 'the 30-minute wildfire checklist',
  },
  'beforethefloodkit.com': {
    name: 'Before the Flood Kit',
    checklist: 'https://beforethefloodkit.com/downloads/30-minute-before-the-flood-checklist/',
    checklistLabel: 'the 30-minute flood checklist',
  },
  'beforetheclaimkit.com': {
    name: 'Before the Claim',
    checklist: 'https://beforetheclaimkit.com/protect-your-claim/',
    checklistLabel: 'the 30-minute documentation checklist',
  },
};

const JMAP_SESSION = 'https://api.fastmail.com/jmap/session';

function redirect(to) {
  return { statusCode: 303, headers: { Location: to }, body: '' };
}

async function jmap(token, methodCalls) {
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
  const session = await (await fetch(JMAP_SESSION, { headers })).json();
  const accountId = session.primaryAccounts['urn:ietf:params:jmap:mail'];
  const apiUrl = session.apiUrl;

  const mbRes = await (
    await fetch(apiUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
        methodCalls: [
          ['Mailbox/query', { accountId, filter: { role: 'drafts' } }, 'q1'],
        ],
      }),
    })
  ).json();
  const draftsId = mbRes.methodResponses[0][1].ids[0];
  if (!draftsId) throw new Error('no drafts mailbox');

  const res = await (
    await fetch(apiUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        using: [
          'urn:ietf:params:jmap:core',
          'urn:ietf:params:jmap:mail',
          'urn:ietf:params:jmap:submission',
        ],
        methodCalls: methodCalls(accountId, draftsId),
      }),
    })
  ).json();

  for (const [name, data] of res.methodResponses) {
    if (data.notCreated || data.notUpdated) {
      throw new Error(`${name} failed: ${JSON.stringify(data.notCreated || data.notUpdated)}`);
    }
  }
  return res;
}

function sendEmail(token, { from, to, subject, text }) {
  return jmap(token, (accountId, draftsId) => [
    [
      'Email/set',
      {
        accountId,
        create: {
          draft: {
            mailboxIds: { [draftsId]: true },
            from: [{ email: from }],
            to: [{ email: to }],
            subject,
            bodyStructure: { type: 'text/plain', partId: 'text' },
            bodyValues: { text: { value: text } },
          },
        },
      },
      'c1',
    ],
    [
      'EmailSubmission/set',
      {
        accountId,
        create: {
          s1: {
            emailId: '#draft',
            envelope: { mailFrom: { email: from }, rcptTo: [{ email: to }] },
          },
        },
      },
      'c2',
    ],
  ]);
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method not allowed' };

  const token = process.env.FASTMAIL_TOKEN;
  if (!token) {
    console.error('forward-lead: FASTMAIL_TOKEN is not set');
    return { statusCode: 500, body: 'Lead forwarding is not configured yet.' };
  }

  const params = new URLSearchParams(event.body || '');
  // Honeypot — silently "succeed" for bots.
  if (params.get('bot-field')) return redirect('/thank-you/');

  const host = (event.headers.host || event.headers.Host || '').split(':')[0].toLowerCase();
  const domain = host.replace(/^www\./, '');
  const kit = KITS[domain];
  if (!kit) {
    console.error(`forward-lead: unknown host ${host}`);
    return { statusCode: 400, body: 'Unknown site.' };
  }

  const hello = `hello@${domain}`;
  const formName = params.get('form-name') || 'kit-lead';
  const email = (params.get('email') || '').trim();
  const name = (params.get('name') || '').trim();
  const message = (params.get('message') || '').trim();
  const isContact = formName.includes('contact');

  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return redirect('/thank-you/');
  }

  try {
    // 1. Notify the site's hello@ inbox.
    const notifyLines = [
      `New ${kit.name} lead — ${formName}`,
      '',
      `Name: ${name || '(not given)'}`,
      `Email: ${email}`,
    ];
    if (message) notifyLines.push('', 'Message:', message);
    notifyLines.push('', `Page: ${event.headers.referer || '(unknown)'}`);
    await sendEmail(token, {
      from: hello,
      to: hello,
      subject: `New ${formName} lead: ${email}`,
      text: notifyLines.join('\n'),
    });

    // 2. Deliver the magnet (or confirmation) to the lead.
    if (isContact) {
      await sendEmail(token, {
        from: hello,
        to: email,
        subject: `We got your message — ${kit.name}`,
        text: [
          `Hi${name ? ' ' + name : ''},`,
          '',
          `Thanks for reaching out to ${kit.name}. We read every message and will get back to you shortly.`,
          '',
          `— The ${kit.name} team`,
        ].join('\n'),
      });
    } else {
      await sendEmail(token, {
        from: hello,
        to: email,
        subject: `Your ${kit.checklistLabel}`,
        text: [
          `Hi${name ? ' ' + name : ''},`,
          '',
          `Here's ${kit.checklistLabel}, as promised:`,
          kit.checklist,
          '',
          'Work through it one room at a time — most people finish in about 30 minutes.',
          '',
          'When you want the guided version (photo room-walks, receipt capture, serial-number inventory, and a claim log that lives off-site), the ClaimReady Vault is $39 for 12 months:',
          `https://app.beforethestormkit.com/?hazard=${domain.includes('fire') ? 'fire' : domain.includes('flood') ? 'flood' : domain.includes('claim') ? 'claim' : 'storm'}`,
          '',
          `— The ${kit.name} team`,
        ].join('\n'),
      });
    }
  } catch (err) {
    console.error('forward-lead send failed:', err.message);
    // Still redirect to thank-you so the visitor never sees an error page.
  }

  return redirect('/thank-you/');
};
