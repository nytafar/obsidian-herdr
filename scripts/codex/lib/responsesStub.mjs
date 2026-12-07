// A synthetic Responses endpoint for the rig. No account, no network: it
// answers on 127.0.0.1 inside the rig's own network namespace. What it says
// depends on the latest user text:
//
//   run <label>    a shell call that appends <label> to the count file on the
//                  host, then prints 42: the rig counts executions where they happen
//   patch <label>  an apply_patch call (a file change approval)
//   slow <label>   an assistant message streamed in deltas over ~6 s
//   anything else  "ok <text>"
//
// After a function_call_output it answers "done <call_id>". The title request
// App Server makes on its own gets a fixed title.
import { createServer } from 'node:http';

const sseEvent = (ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`;
const created = (id) => ({ type: 'response.created', response: { id } });
// Usage grows with the request, so a client's context readout has numbers to show.
const completed = (id, inputTokens = 0) => ({
	type: 'response.completed',
	response: {
		id,
		usage: { input_tokens: inputTokens, input_tokens_details: null, output_tokens: inputTokens ? 12 : 0, output_tokens_details: null, total_tokens: inputTokens ? inputTokens + 12 : 0 },
	},
});
const message = (id, text) => ({
	type: 'response.output_item.done',
	item: { type: 'message', role: 'assistant', id, content: [{ type: 'output_text', text }] },
});
const functionCall = (callId, args) => ({
	type: 'response.output_item.done',
	item: { type: 'function_call', call_id: callId, name: 'exec_command', arguments: JSON.stringify(args) },
});

function textOf(item) {
	if (!item || item.type !== 'message') return '';
	const c = item.content;
	if (typeof c === 'string') return c;
	return (c ?? []).map((p) => p.text ?? '').join('');
}

// With `stub.capture` set, each request also records the input items after the
// last assistant message (the new turn as the model sees it), texts cut at 4000.
const tailOf = (input) => {
	let i = input.length;
	while (i > 0 && !(input[i - 1].type === 'message' && input[i - 1].role === 'assistant')) i--;
	return JSON.parse(JSON.stringify(input.slice(i), (k, v) => (typeof v === 'string' && v.length > 4000 ? `${v.slice(0, 4000)}…[${v.length}]` : v)));
};

export function startStub({ countFile, log = () => {} }) {
	const requests = [];
	const stub = { capture: false };
	let seq = 0;
	const server = createServer((req, res) => {
		let body = '';
		req.on('data', (d) => (body += d));
		req.on('end', () => {
			if (req.method !== 'POST' || !req.url.includes('/responses')) {
				res.writeHead(404).end();
				return;
			}
			let json = {};
			try {
				json = JSON.parse(body);
			} catch {
				/* keep empty */
			}
			const input = Array.isArray(json.input) ? json.input : [];
			const last = input[input.length - 1];
			const users = input.filter((i) => i.type === 'message' && i.role === 'user');
			const lastUser = textOf(users[users.length - 1]).trim();
			const n = ++seq;
			const rid = `resp-${n}`;
			// A rough token count of the request: what the stub reports as input usage.
			const inputTokens = Math.ceil(body.length / 4);
			let decision;
			let events;
			let slow = false;
			if (lastUser.startsWith('Generate a concise')) {
				decision = 'title';
				events = [created(rid), message(`msg-${n}`, 'Test title'), completed(rid, inputTokens)];
			} else if (last?.type === 'function_call_output') {
				decision = `done:${last.call_id}`;
				events = [created(rid), message(`msg-${n}`, `done ${last.call_id}`), completed(rid, inputTokens)];
			} else {
				const m = /^(run|patch|slow)\s+(\S+)/.exec(lastUser.split('\n').pop() ?? '') ?? /^(run|patch|slow)\s+(\S+)/.exec(lastUser);
				if (m && m[1] === 'run') {
					const callId = `call-${m[2]}-${n}`;
					decision = `exec:${callId}`;
					events = [created(rid), functionCall(callId, { cmd: `echo ${m[2]} >> ${countFile} && echo 42`, yield_time_ms: 5000 }), completed(rid, inputTokens)];
				} else if (m && m[1] === 'patch') {
					const callId = `call-${m[2]}-${n}`;
					decision = `patch:${callId}`;
					const patch = `*** Begin Patch\n*** Add File: ${m[2]}.txt\n+hello ${m[2]}\n*** End Patch`;
					events = [created(rid), functionCall(callId, { cmd: `apply_patch <<'EOF'\n${patch}\nEOF\n` }), completed(rid, inputTokens)];
				} else if (m && m[1] === 'slow') {
					decision = `slow:${m[2]}`;
					slow = true;
					events = [];
				} else {
					decision = 'ok';
					events = [created(rid), message(`msg-${n}`, `ok ${lastUser.slice(0, 40)}`), completed(rid, inputTokens)];
				}
			}
			const outputs = input.filter((i) => i.type === 'function_call_output').map((i) => i.call_id);
			// What the model request asked for: whether a turn's model and effort overrides reached it.
			const entry = { n, at: Date.now(), decision, lastUser: lastUser.slice(0, 80), outputs, model: json.model ?? null, reasoning: json.reasoning ?? null };
			if (stub.capture) entry.inputTail = tailOf(input);
			requests.push(entry);
			log(`stub #${n} ${decision} (user: ${entry.lastUser.slice(0, 40)})`);
			res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
			if (!slow) {
				res.end(events.map(sseEvent).join(''));
				return;
			}
			// Streamed: created, item added, 30 deltas 200 ms apart, item done, completed.
			const words = Array.from({ length: 30 }, (_, i) => `w${i} `);
			const id = `msg-${n}`;
			res.write(sseEvent(created(rid)));
			res.write(
				sseEvent({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', role: 'assistant', id, status: 'in_progress', content: [] } }),
			);
			let i = 0;
			const timer = setInterval(() => {
				if (res.destroyed) {
					clearInterval(timer);
					entry.aborted = true;
					return;
				}
				if (i < words.length) {
					res.write(sseEvent({ type: 'response.output_text.delta', item_id: id, output_index: 0, content_index: 0, delta: words[i++] }));
					return;
				}
				clearInterval(timer);
				res.end(sseEvent(message(id, words.join('').trim())) + sseEvent(completed(rid, inputTokens)));
			}, 200);
			// res, not req: a request's 'close' fires once its body is read.
			res.on('close', () => clearInterval(timer));
		});
	});
	return new Promise((resolve) => {
		server.listen(0, '127.0.0.1', () => {
			resolve(Object.assign(stub, { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => server.close() }));
		});
	});
}
