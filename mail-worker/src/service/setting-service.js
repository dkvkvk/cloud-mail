import KvConst from '../const/kv-const';
import setting from '../entity/setting';
import orm from '../entity/orm';
import {settingConst, verifyRecordType} from '../const/entity-const';
import fileUtils from '../utils/file-utils';
import r2Service from './r2-service';
import constant from '../const/constant';
import BizError from '../error/biz-error';
import {t} from '../i18n/i18n'
import verifyRecordService from './verify-record-service';
import userContext from '../security/user-context';
import domainUtils from '../utils/domain-uitls';
import userService from './user-service';
import { dbInit } from '../init/init';

function normalizeVerbaMailUrl(value) {
	const raw = String(value ?? '').trim();
	if (!raw) return '';
	let parsed;
	try {
		parsed = new URL(raw);
	} catch {
		throw new BizError(t('invalidVerbaMailUrl'));
	}
	const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
	if ((parsed.protocol !== 'https:' && !(isLocal && parsed.protocol === 'http:'))
		|| parsed.username || parsed.password) {
		throw new BizError(t('invalidVerbaMailUrl'));
	}
	if (!parsed.pathname || parsed.pathname === '/') {
		parsed.pathname = '/v1/internal/mail-send';
	} else {
		parsed.pathname = parsed.pathname.replace(/\/+$/, '');
		if (parsed.pathname.endsWith('/v1/internal/mail-status')) {
			parsed.pathname = `${parsed.pathname.slice(0, -'/mail-status'.length)}/mail-send`;
		}
	}
	parsed.search = '';
	parsed.hash = '';
	return parsed.toString();
}

function toVerbaStatusUrl(sendUrl) {
	const parsed = new URL(sendUrl);
	if (parsed.pathname.endsWith('/mail-send')) {
		parsed.pathname = `${parsed.pathname.slice(0, -'/mail-send'.length)}/mail-status`;
	} else {
		parsed.pathname = '/v1/internal/mail-status';
	}
	return parsed.toString();
}

const settingService = {

	async refresh(c) {
		const [settingRow, cached] = await Promise.all([
			orm(c).select().from(setting).get(),
			c.env.kv.get(KvConst.SETTING, { type: 'json' })
		]);
		settingRow.resendTokens = JSON.parse(settingRow.resendTokens);
		settingRow.r2Domain = '';
		settingRow.version = constant.SETTING_VERSION;
		settingRow.admin = cached?.admin;
		await this.syncAdmin(c, settingRow);
		await c.env.kv.put(KvConst.SETTING, JSON.stringify(settingRow));
		return this.load(c, settingRow);
	},

	async query(c) {

		const current = c.get?.('setting');
		if (current?.version === constant.SETTING_VERSION && this.adminCacheMatches(c.env, current)) {
			return current;
		}

		const setting = await c.env.kv.get(KvConst.SETTING, { type: 'json' });

		if (setting?.version !== constant.SETTING_VERSION) {
			await dbInit.init(c);
			return this.refresh(c);
		}

		if (await this.syncAdmin(c, setting)) {
			await c.env.kv.put(KvConst.SETTING, JSON.stringify(setting));
		}

		return this.load(c, setting);
	},

	async syncAdmin(c, setting) {
		if (this.adminCacheMatches(c.env, setting)) return false;
		setting.admin = c.env.admin && c.env.password ? await userService.initAdmin(c) : undefined;
		return true;
	},

	adminCacheMatches(env, cached) {
		if (cached?.admin) return cached.admin === env.admin;
		return !env.admin || !env.password;
	},

	load(c, setting) {
		let domainList = c.env.domain;

		if (typeof domainList === 'string') {
			try {
				domainList = JSON.parse(domainList)
			} catch (error) {
				throw new BizError(t('notJsonDomain'));
			}
		}

		if (!c.env.domain) {
			throw new BizError(t('noDomainVariable'));
		}

		domainList = domainList.map(item => '@' + item);
		setting.domainList = domainList;

		let projectLink = c.env.project_link;
		if (typeof projectLink === 'string' && projectLink === 'false') {
			projectLink = false
		} else if (projectLink === false) {
			projectLink = false
		} else {
			projectLink = true
		}

		setting.projectLink = projectLink;
		setting.loginVerify ??= settingConst.loginVerify.CLOSE;
		setting.loginVerifyCount ??= 1;
		setting.verbaMailUrl ??= '';
		setting.verbaMailKey ??= '';
		setting.verbaMailStatus ??= settingConst.verbaMailStatus.CLOSE;

		setting.emailPrefixFilter = setting.emailPrefixFilter.split(",").filter(Boolean);
		setting.autoRefresh = Number(setting.autoRefresh) === 1 ? 1 : 2; // 1 关闭，2 开启

		c.set?.('setting', setting);
		return setting;
	},

	async get(c) {

		const [rawSetting, recordList] = await Promise.all([
			await this.query(c),
			verifyRecordService.selectListByIP(c)
		]);
		const settingRow = {
			...rawSetting,
			resendTokens: { ...rawSetting.resendTokens }
		};

		settingRow.secretKey = settingRow.secretKey ? `${settingRow.secretKey.slice(0, 6)}******` : null;

		Object.keys(settingRow.resendTokens).forEach(key => {
			settingRow.resendTokens[key] = `${settingRow.resendTokens[key].slice(0, 12)}******`;
		});

		settingRow.s3AccessKey = settingRow.s3AccessKey ? `${settingRow.s3AccessKey.slice(0, 12)}******` : null;
		settingRow.s3SecretKey = settingRow.s3SecretKey ? `${settingRow.s3SecretKey.slice(0, 12)}******` : null;
		settingRow.tgBotToken = settingRow.tgBotToken ? `${settingRow.tgBotToken.slice(0, 20)}******` : null;
		settingRow.verbaMailKey = settingRow.verbaMailKey ? `${settingRow.verbaMailKey.slice(0, 6)}******` : '';
		settingRow.hasR2 = !!c.env.r2
		settingRow.hasCfEmail = !!c.env.email

		let regVerifyOpen = false
		let addVerifyOpen = false
		let loginVerifyOpen = false

		recordList.forEach(row => {
			if (row.type === verifyRecordType.REG) {
				regVerifyOpen = row.count >= settingRow.regVerifyCount
			}
			if (row.type === verifyRecordType.ADD) {
				addVerifyOpen = row.count >= settingRow.addVerifyCount
			}
			if (row.type === verifyRecordType.LOGIN) {
				loginVerifyOpen = row.count >= settingRow.loginVerifyCount
			}
		})

		settingRow.regVerifyOpen = regVerifyOpen
		settingRow.addVerifyOpen = addVerifyOpen
		settingRow.loginVerifyOpen = loginVerifyOpen

		settingRow.storageType = await r2Service.storageType(c);

		return settingRow;
	},

	async set(c, params) {
		const days = params.trashCleanDays;
		if (days !== undefined && (!Number.isSafeInteger(days) || days < 0 || days > 3650)) {
			throw new BizError(t('invalidTrashCleanDays'));
		}
		const settingData = await this.query(c);
		let resendTokens = { ...settingData.resendTokens, ...params.resendTokens };
		Object.keys(resendTokens).forEach(domain => {
			if (!resendTokens[domain]) delete resendTokens[domain];
		});

		if (Array.isArray(params.emailPrefixFilter)) {
			params.emailPrefixFilter = params.emailPrefixFilter + '';
		}

		if (Array.isArray(params.aiCodeFilter)) {
			params.aiCodeFilter = params.aiCodeFilter + '';
		}

		if (params.webhookUrl !== undefined) {
			params.webhookUrl = domainUtils.toOssDomain(params.webhookUrl) || '';
		}

		if (params.verbaMailUrl !== undefined) {
			params.verbaMailUrl = normalizeVerbaMailUrl(params.verbaMailUrl);
		}

		if (params.verbaMailKey !== undefined) {
			const maskedVerbaKey = settingData.verbaMailKey ? `${settingData.verbaMailKey.slice(0, 6)}******` : '';
			if (maskedVerbaKey && params.verbaMailKey === maskedVerbaKey) {
				delete params.verbaMailKey;
			} else {
				params.verbaMailKey = String(params.verbaMailKey).trim();
			}
		}

		if (params.verbaMailStatus !== undefined) {
			params.verbaMailStatus = Number(params.verbaMailStatus) === settingConst.verbaMailStatus.OPEN
				? settingConst.verbaMailStatus.OPEN
				: settingConst.verbaMailStatus.CLOSE;
			if (params.verbaMailStatus === settingConst.verbaMailStatus.OPEN) {
				const nextUrl = params.verbaMailUrl ?? settingData.verbaMailUrl;
				const nextKey = params.verbaMailKey ?? settingData.verbaMailKey;
				if (!nextUrl || !nextKey) {
					throw new BizError(t('verbaMailConfigRequired'));
				}
			}
		}

		params.resendTokens = JSON.stringify(resendTokens);

		if (params.autoRefresh !== undefined) {
			params.autoRefresh = Number(params.autoRefresh) === 1 ? 1 : 2;
		}

		if (params.loginVerifyCount !== undefined && (!Number.isSafeInteger(params.loginVerifyCount) || params.loginVerifyCount < 1)) {
			params.loginVerifyCount = 1;
		}

		await orm(c).update(setting).set({ ...params }).returning().get();
		await this.refresh(c);
	},

	async deleteBackground(c) {

		const { background } = await this.query(c);
		if (!background) return

		if (background.startsWith('http')) {
			await orm(c).update(setting).set({ background: '' }).run();
			await this.refresh(c)
			return;
		}

		if (background) {
			await r2Service.delete(c,background)
			await orm(c).update(setting).set({ background: '' }).run();
			await this.refresh(c)
		}
	},

	async setBackground(c, params) {

		let { background } = params

		await this.deleteBackground(c);

		if (background && !background.startsWith('http')) {

			const file = fileUtils.base64ToFile(background)

			const arrayBuffer = await file.arrayBuffer();
			background = constant.BACKGROUND_PREFIX + await fileUtils.getBuffHash(arrayBuffer) + fileUtils.getExtFileName(file.name);


			await r2Service.putObj(c, background, arrayBuffer, {
				contentType: file.type,
				cacheControl: `public, max-age=31536000, immutable`,
				contentDisposition: `inline; filename="${file.name}"`
			});

		}

		await orm(c).update(setting).set({ background }).run();
		await this.refresh(c);
		return background;
	},


	async setBlacklist(c, params) {
		const { blackSubject, blackContent, blackFrom  } = params
		await orm(c).update(setting).set({ blackSubject, blackContent, blackFrom }).run();
		await this.refresh(c);
		return this.get(c);
	},

	async testVerbaMail(c, params = {}) {
		const settingData = await this.query(c);
		const rawUrl = params.verbaMailUrl !== undefined ? params.verbaMailUrl : settingData.verbaMailUrl;
		const url = normalizeVerbaMailUrl(rawUrl);
		const maskedVerbaKey = settingData.verbaMailKey ? `${settingData.verbaMailKey.slice(0, 6)}******` : '';
		const providedKey = typeof params.verbaMailKey === 'string' ? params.verbaMailKey.trim() : '';
		const key = (!providedKey || (maskedVerbaKey && providedKey === maskedVerbaKey))
			? settingData.verbaMailKey
			: providedKey;

		if (!url || !key) {
			throw new BizError(t('verbaMailConfigRequired'));
		}

		const statusUrl = toVerbaStatusUrl(url);
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 12000);
		let response;
		let usedLegacyProbe = false;
		try {
			// Prefer read-only GET /v1/internal/mail-status; fall back to POST {} if older server returns 404/405.
			response = await fetch(statusUrl, {
				method: 'GET',
				headers: {
					'Accept': 'application/json',
					'X-Verba-Mail-Key': key
				},
				redirect: 'manual',
				signal: controller.signal
			});
			if (response.status === 404 || response.status === 405) {
				usedLegacyProbe = true;
				response = await fetch(url, {
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						'X-Verba-Mail-Key': key
					},
					body: '{}',
					redirect: 'manual',
					signal: controller.signal
				});
			}
		} catch (error) {
			throw new BizError(t('verbaMailTestFailed', { reason: error.message || 'network_error', interpolation: { escapeValue: false } }));
		} finally {
			clearTimeout(timer);
		}

		const rawText = await response.text();
		let body = null;
		try {
			body = JSON.parse(rawText);
		} catch {
			body = null;
		}

		if (!usedLegacyProbe && response.status === 200 && body?.ok) {
			return {
				ok: true,
				status: 200,
				app: body.app?.name || '',
				availableChannels: Number(body.availableChannels ?? 0),
				primaryChannel: body.primaryChannel || ''
			};
		}
		if (usedLegacyProbe && response.status === 400 && body?.error === 'invalid_request') {
			return { ok: true, status: response.status };
		}
		if (response.status === 401 && body?.error === 'invalid_mail_key') {
			throw new BizError(t('verbaMailInvalidKey'));
		}
		if (response.status === 403 && body?.error === 'mail_client_disabled') {
			throw new BizError(t('verbaMailClientDisabled'));
		}
		if (response.status === 503 && body?.error === 'internal_mail_disabled') {
			throw new BizError(t('verbaMailServerDisabled'));
		}
		const snippet = rawText.replace(/\s+/g, ' ').trim().slice(0, 120);
		const reason = body?.error || `HTTP ${response.status}${snippet ? ` (${snippet})` : ''}`;
		throw new BizError(t('verbaMailTestFailed', { reason, interpolation: { escapeValue: false } }));
	},

	async websiteConfig(c) {

		const settingRow = await this.get(c);
		const token = await userContext.getToken(c);

		return {
			register: settingRow.register,
			title: settingRow.title,
			manyEmail: settingRow.manyEmail,
			addEmail: settingRow.addEmail,
			autoRefresh: settingRow.autoRefresh,
			trashCleanDays: settingRow.trashCleanDays,
			addEmailVerify: settingRow.addEmailVerify,
			registerVerify: settingRow.registerVerify,
			loginVerify: settingRow.loginVerify,
			send: settingRow.send,
			r2Domain: settingRow.r2Domain,
			siteKey: settingRow.siteKey,
			background: settingRow.background,
			loginOpacity: settingRow.loginOpacity,
			domainList: settingRow.loginDomain === 1 && !token ? [] : settingRow.domainList,
			regKey: settingRow.regKey,
			regVerifyOpen: settingRow.regVerifyOpen,
			addVerifyOpen: settingRow.addVerifyOpen,
			loginVerifyOpen: settingRow.loginVerifyOpen,
			noticeTitle: settingRow.noticeTitle,
			noticeContent: settingRow.noticeContent,
			noticeType: settingRow.noticeType,
			noticeDuration: settingRow.noticeDuration,
			noticePosition: settingRow.noticePosition,
			noticeWidth: settingRow.noticeWidth,
			noticeOffset: settingRow.noticeOffset,
			notice: settingRow.notice,
			loginDomain: settingRow.loginDomain,
			linuxdoClientId: settingRow.linuxdoClientId,
			linuxdoSwitch: settingRow.linuxdoSwitch,
			githubClientId: settingRow.githubClientId,
			githubSwitch: settingRow.githubSwitch,
			googleClientId: settingRow.googleClientId,
			googleSwitch: settingRow.googleSwitch,
			minEmailPrefix: settingRow.minEmailPrefix,
			projectLink: settingRow.projectLink
		};
	},

};

export default settingService;
