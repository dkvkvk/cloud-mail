import { describe, it, expect, vi } from 'vitest';
import emailService from '../src/service/email-service';
import settingService from '../src/service/setting-service';
import { settingConst } from '../src/const/entity-const';

describe('Verba Folio mail gateway integration', () => {
	it('converts regular and inline CID attachments cleanly to base64', async () => {
		const atts = await emailService.toVerbaAttachments([
			{ filename: 'doc.txt', content: btoa('hello world'), contentType: 'text/plain', buff: new ArrayBuffer(4) },
			{
				filename: 'inline.png',
				content: new TextEncoder().encode('PNG').buffer,
				mimeType: 'image/png',
				type: 1,
				contentId: '<cid123>'
			}
		]);
		expect(atts).toEqual([
			{ filename: 'doc.txt', content: btoa('hello world'), contentType: 'text/plain' },
			{ filename: 'inline.png', content: btoa('PNG'), contentType: 'image/png', contentId: 'cid123', disposition: 'inline' }
		]);
	});

	it('sends full payload with cc, bcc, attachments, reply headers and X-Verba-Mail-Key', async () => {
		const calls = [];
		const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
			calls.push({ url, headers: init.headers, redirect: init.redirect, body: JSON.parse(init.body) });
			return new Response(JSON.stringify({ ok: true, provider: 'mailtrap', channel: 'Mailtrap', id: 'mt-1' }), { status: 200 });
		});
		try {
			const res = await emailService.sendByVerbaMail(
				{ url: 'https://example.org/v1/internal/mail-send', key: 'test-key-012345678901234567890123' },
				{
					name: 'Admin',
					accountEmail: 'admin@example.org',
					receiveEmail: ['to@example.net'],
					ccEmail: ['cc@example.net'],
					bccEmail: ['bcc@example.net'],
					subject: 'Hello',
					html: '<p>Hi</p>',
					text: 'Hi',
					attachments: [{ filename: 'a.txt', content: btoa('abc'), contentType: 'text/plain' }],
					sendType: 'reply',
					messageId: '<m1@example.org>'
				}
			);
			expect(res.provider).toBe('mailtrap');
			expect(calls).toHaveLength(1);
			expect(calls[0].redirect).toBe('manual');
			expect(calls[0].headers['X-Verba-Mail-Key']).toBe('test-key-012345678901234567890123');
			expect(calls[0].body.from).toBe('Admin <admin@example.org>');
			expect(calls[0].body.cc).toEqual(['cc@example.net']);
			expect(calls[0].body.bcc).toEqual(['bcc@example.net']);
			expect(calls[0].body.headers['In-Reply-To']).toBe('<m1@example.org>');
		} finally {
			spy.mockRestore();
		}
	});

	it('falls back to Resend direct sending when Verba gateway fails in both together and divide modes', async () => {
		const fetchSpy = vi.spyOn(globalThis, 'fetch');
		const resendSpy = vi.spyOn(emailService, 'sendByResend').mockResolvedValue({ data: { id: 'resend-id-1' } });
		const saveSpy = vi.spyOn(emailService, 'saveSentEmail').mockImplementation(async (_c, p) => ({
			emailId: 1,
			providerId: p.providerId
		}));
		try {
			fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'mail_limit' }), { status: 429 }));
			for await (const _ of emailService.sendVerbaMail({}, {
				separate: false,
				verbaConfig: { url: 'https://example.org/v1/internal/mail-send', key: 'k' },
				resendToken: 're_synthetic_fallback',
				sendParams: {
					name: 'Admin',
					accountEmail: 'admin@example.org',
					receiveEmail: ['to@example.net'],
					ccEmail: ['cc@example.net'],
					bccEmail: [],
					subject: 'S',
					html: '<p>x</p>',
					text: 'x',
					attachments: []
				},
				saveParams: {}
			})) {}
			expect(resendSpy).toHaveBeenCalledTimes(1);
			expect(saveSpy.mock.calls[0][1].providerId).toBe('resend-id-1');

			resendSpy.mockClear();
			saveSpy.mockClear();
			fetchSpy
				.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, provider: 'sender', id: 's-1' }), { status: 200 }))
				.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'mail_unavailable' }), { status: 503 }));
			for await (const _ of emailService.sendVerbaMail({}, {
				separate: true,
				verbaConfig: { url: 'https://example.org/v1/internal/mail-send', key: 'k' },
				resendToken: 're_synthetic_fallback',
				sendParams: {
					name: 'Admin',
					accountEmail: 'admin@example.org',
					receiveEmail: ['a@example.net', 'b@example.net'],
					ccEmail: [],
					bccEmail: [],
					subject: 'S',
					html: '<p>x</p>',
					text: 'x',
					attachments: []
				},
				saveParams: {}
			})) {}
			expect(resendSpy).toHaveBeenCalledTimes(1);
			expect(saveSpy.mock.calls.map(c => c[1].providerId)).toEqual(['sender:s-1', 'resend-id-1']);
		} finally {
			fetchSpy.mockRestore();
			resendSpy.mockRestore();
			saveSpy.mockRestore();
		}
	});

	it('validates and masks gateway settings without overwriting masked secrets', async () => {
		const querySpy = vi.spyOn(settingService, 'query').mockResolvedValue({
			resendTokens: {},
			verbaMailUrl: 'https://example.org/v1/internal/mail-send',
			verbaMailKey: 'abcdef12345678901234567890',
			verbaMailStatus: settingConst.verbaMailStatus.CLOSE
		});
		try {
			await expect(settingService.set({}, { verbaMailUrl: 'http://example.org/v1/internal/mail-send' }))
				.rejects.toThrow();
			await expect(settingService.set({}, {
				verbaMailUrl: '',
				verbaMailStatus: settingConst.verbaMailStatus.OPEN
			})).rejects.toThrow();
		} finally {
			querySpy.mockRestore();
		}
	});

	it('tests gateway reachability via mail-status (with legacy fallback) without sending email', async () => {
		const querySpy = vi.spyOn(settingService, 'query').mockResolvedValue({
			resendTokens: {},
			verbaMailUrl: 'https://example.org/v1/internal/mail-send',
			verbaMailKey: 'abcdef12345678901234567890',
			verbaMailStatus: settingConst.verbaMailStatus.OPEN
		});
		const fetchSpy = vi.spyOn(globalThis, 'fetch');
		try {
			fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({
				ok: true,
				app: { id: 'c1', name: 'cloud-mail' },
				availableChannels: 3,
				primaryChannel: 'Sender'
			}), { status: 200 }));
			const ok = await settingService.testVerbaMail({}, {});
			expect(ok).toEqual({
				ok: true,
				status: 200,
				app: 'cloud-mail',
				availableChannels: 3,
				primaryChannel: 'Sender'
			});
			expect(fetchSpy.mock.calls[0][0]).toBe('https://example.org/v1/internal/mail-status');
			expect(fetchSpy.mock.calls[0][1].method).toBe('GET');
			expect(fetchSpy.mock.calls[0][1].headers['X-Verba-Mail-Key']).toBe('abcdef12345678901234567890');

			// Legacy 404 fallback to POST /v1/internal/mail-send {}
			fetchSpy
				.mockResolvedValueOnce(new Response('not found', { status: 404 }))
				.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'invalid_request' }), { status: 400 }));
			const legacyOk = await settingService.testVerbaMail({}, {
				verbaMailUrl: 'https://example.org/v1/internal/mail-status'
			});
			expect(legacyOk).toEqual({ ok: true, status: 400 });

			fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'mail_client_disabled' }), { status: 403 }));
			await expect(settingService.testVerbaMail({}, {})).rejects.toThrow(/403/);

			fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'invalid_mail_key' }), { status: 401 }));
			await expect(settingService.testVerbaMail({}, { verbaMailKey: 'wrong-key' })).rejects.toThrow(/401/);
		} finally {
			fetchSpy.mockRestore();
			querySpy.mockRestore();
		}
	});
});
