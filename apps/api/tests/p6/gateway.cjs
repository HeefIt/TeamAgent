// 仅用于 P6 本机虚构演练：绑定在一次性 DB 的网络命名空间，宿主发布在回环随机端口。
const { createServer } = require('node:http');

const calls = [];
const model = 'p6-fictional';
const usage = { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 };
const text = JSON.stringify({
  highlights: [],
  progress: [],
  blocked: [],
  stillOpen: [],
  decisionsNeeded: [],
});

function chunk(delta, finish, tokens) {
  return `data: ${JSON.stringify({ id: 'p6-fixture', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }], usage: tokens })}\n\n`;
}

createServer(async (req, res) => {
  const json = (value) =>
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify(value));
  try {
    if (req.method === 'GET' && req.url === '/state') {
      return json(
        calls.map(({ stream, kind, disconnected, finished }) => ({
          stream,
          kind,
          disconnected,
          finished,
        })),
      );
    }
    const release = /^\/release\/(\d+)$/.exec(req.url ?? '');
    if (req.method === 'POST' && release) {
      const call = calls[Number(release[1])];
      if (call?.kind !== 'fixed' || call.disconnected || call.finished) {
        return res.writeHead(409).end();
      }
      call.finished = true;
      if (call.stream) {
        call.res.end(
          `${chunk({ role: 'assistant', content: text }, null)}${chunk({}, 'stop', usage)}data: [DONE]\n\n`,
        );
      } else {
        call.res.writeHead(200, { 'content-type': 'application/json' });
        call.res.end(
          JSON.stringify({
            choices: [{ message: { content: text } }],
            model,
            usage,
          }),
        );
      }
      return json({ released: true });
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      return res.writeHead(404).end();
    }
    const buffers = [];
    for await (const data of req) buffers.push(data);
    const body = JSON.parse(Buffer.concat(buffers).toString('utf8'));
    const stream = body.stream === true;
    const kind =
      Array.isArray(body.tools) && body.tools.length ? 'qa' : 'fixed';
    // 不保留请求正文。只挂起连接，方便测试者在可控时机操作。
    const call = { kind, stream, disconnected: false, finished: false, res };
    calls.push(call);
    res.once('close', () => {
      call.disconnected = !res.writableFinished;
    });
    if (stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': held\n\n');
    }
  } catch {
    res.writeHead(500).end();
  }
}).listen(19110, '0.0.0.0');
