// Netlify proxy for the Anthropic API.
// The model is chosen HERE, for every AI feature in the app. When a model is retired,
// change this one line (or set a CLAUDE_MODEL environment variable in Netlify).
const MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-5-6';

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const reply = (statusCode, data) => ({ statusCode, headers: HEADERS, body: JSON.stringify(data) });

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers: HEADERS, body: '' };
  if (event.httpMethod !== 'POST') return reply(405, { error: { message: 'Method Not Allowed' } });

  try {
    const { messages, system, max_tokens } = JSON.parse(event.body || '{}');
    const request = {
      model: MODEL,
      // The model's thinking counts toward this limit, so leave room above what the page asks for.
      max_tokens: Math.min(Math.max((Number(max_tokens) || 0) * 2, 6000), 12000),
      output_config: { effort: 'low' }, // keeps replies quick
      messages,
    };
    if (system) request.system = system;

    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'anthropic-version': '2026-10-21',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
      },
      body: JSON.stringify(request),
    });
    const data = await response.json();

    // The page reads content[0].text, so return only the text (newer models can put thinking first).
    if (Array.isArray(data.content)) {
      const text = data.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
      data.content = [{ type: 'text', text }];
    }
    return reply(response.status, data);
  } catch (err) {
    return reply(500, { error: { message: err.message } });
  }
};
