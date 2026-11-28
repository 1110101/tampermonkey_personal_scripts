// ==UserScript==
// @name         1110101 · PAYBACK Coupon Activator
// @namespace    1110101
// @version      1.2.2
// @description  Activates PAYBACK eCoupons with start/pause/stop, counters, network monitoring, rate limit protection and organic delays. Shows the real savings in percent or euro on every coupon
// @author       1110101@oczc.de
// @match        https://www.payback.de/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=payback.de
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @sandbox      raw
// @inject-into  page
// @run-at       document-start
// @noframes
// @license      MIT
// @downloadURL  https://raw.githubusercontent.com/1110101/tampermonkey_personal_scripts/main/PAYBACK%20Coupon%20Activator.user.js
// @updateURL    https://raw.githubusercontent.com/1110101/tampermonkey_personal_scripts/main/PAYBACK%20Coupon%20Activator.user.js
// ==/UserScript==

/*
 * CHANGELOG
 *
 * v1.2.2
 * - Fixed every run aborting on the first click: the synthetic PointerEvent got the sandbox window proxy as view
 *
 * v1.2.0
 * - Savings badge on every coupon: NFACH °P as percent, EXTRA °P and BIS ZU °P as euro, Aral as ct per liter
 * - Preferences moved from localStorage to GM storage, old values are migrated once
 * - Page globals (fetch, XHR) accessed through unsafeWindow
 *
 * v1.1.0
 * - Alternates between both coupon columns instead of working down one column
 * - Speed control with +/- buttons and 12 levels, adjustable while running
 * - Repository metadata and code style
 * - Fixed minimized pill showing next to the open panel, ready message logged before coupons were rendered
 *
 * v1.0.0
 * - Initial version: activation loop, counters, fetch/XHR monitoring, backoff, replace dialog handling
 */

/*
 * Design notes
 * - @sandbox raw keeps the script in the page context (MAIN_WORLD): coupon data is read from React fiber props
 *   and fetch/XHR are wrapped for monitoring. With @sandbox DOM both would be invisible.
 * - document-start so the network hooks are installed before Next.js issues its first requests.
 * - Savings assume the standard base rate of 1 °P per 2 € and 1 °P = 1 ct, so NFACH equals N × 0.5 %.
 *   Aral credits 1 °P per 2 liters instead. A few online partners use other base rates, the badge tooltip says so.
 */

(function () {
	'use strict';

	const W = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
	if (W.__pbcaV2Loaded) {
		return;
	}
	W.__pbcaV2Loaded = true;

	const VERSION = '1.2.2';
	const KEY_SETTINGS = 'pbca.settings.v1';
	const KEY_STATS = 'pbca.stats.v1';
	const HOOK_MARK = '__pbcaHook';
	const HOST_ID = 'pbca-host';
	const PENDING_SEL = 'button[data-testid^="coupon-button-"][data-testid$="-not_activated"]';

	// Level 7 equals the former "normal" profile
	const SPEED_LEVELS = [
		{ mult: 2.4, cap: 10 }, { mult: 2.0, cap: 12 }, { mult: 1.7, cap: 14 }, { mult: 1.45, cap: 16 },
		{ mult: 1.25, cap: 19 }, { mult: 1.1, cap: 22 }, { mult: 1.0, cap: 24 }, { mult: 0.88, cap: 27 },
		{ mult: 0.77, cap: 30 }, { mult: 0.67, cap: 34 }, { mult: 0.58, cap: 38 }, { mult: 0.5, cap: 44 }
	];
	const DEFAULT_LEVEL = 7;
	const LEGACY_SPEED = { vorsichtig: 4, normal: 7, flott: 10 };

	// === Storage ===

	// Versions up to 1.1 stored everything in the site's localStorage; import once, then drop it
	const migrateFromLocalStorage = (key) => {
		try {
			const raw = W.localStorage.getItem(key);
			if (raw === null) {
				return undefined;
			}
			W.localStorage.removeItem(key);
			return JSON.parse(raw);
		} catch (_e) {
			return undefined;
		}
	};

	const store = {
		get(key, fallback) {
			try {
				const value = GM_getValue(key);
				if (value !== undefined) {
					return value;
				}
				const legacy = migrateFromLocalStorage(key);
				if (legacy !== undefined) {
					GM_setValue(key, legacy);
					return legacy;
				}
			} catch (err) {
				console.warn('[PBCA] storage read', err);
			}
			return fallback;
		},
		set(key, value) {
			try {
				GM_setValue(key, value);
			} catch (err) {
				console.warn('[PBCA] storage write', err);
			}
		}
	};

	const storedSettings = store.get(KEY_SETTINGS, {});
	const settings = Object.assign(
		{ level: DEFAULT_LEVEL, exclude: '', dryRun: false, maxPerRun: 0, collapsed: false, showSettings: false, showSavings: true },
		storedSettings
	);
	if (settings.speed && !storedSettings.level) {
		settings.level = LEGACY_SPEED[settings.speed] ?? DEFAULT_LEVEL;
	}
	delete settings.speed;
	const saveSettings = () => store.set(KEY_SETTINGS, { ...settings });
	const allTime = Object.assign({ activated: 0, runs: 0 }, store.get(KEY_STATS, {}));
	const saveStats = () => store.set(KEY_STATS, { ...allTime });

	// === Utilities ===

	const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
	const lower = (s) => norm(s).toLowerCase();
	const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
	const rand = (min, max) => min + Math.random() * (max - min);
	const randInt = (min, max) => Math.floor(rand(min, max + 1));
	const now = () => Date.now();
	const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' }[c]));

	const fmtMs = (ms) => {
		if (!Number.isFinite(ms) || ms < 0) {
			return '–';
		}
		const total = Math.round(ms / 1000);
		const min = Math.floor(total / 60);
		const sec = total % 60;
		return min ? `${min}m ${String(sec).padStart(2, '0')}s` : `${sec}s`;
	};

	const shortUrl = (url) => {
		try {
			return new URL(url, location.href).pathname.replace(/\/+$/, '') || '/';
		} catch (_e) {
			return String(url).slice(0, 60);
		}
	};

	const isPaybackHost = (url) => {
		try {
			return /(^|\.)payback\.de$/i.test(new URL(url, location.href).hostname);
		} catch (_e) {
			return false;
		}
	};

	const speed = () => SPEED_LEVELS[clamp(settings.level, 1, SPEED_LEVELS.length) - 1];

	const gauss = () => {
		let u = 0;
		let v = 0;
		while (!u) {
			u = Math.random();
		}
		while (!v) {
			v = Math.random();
		}
		return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
	};

	// Log-normal delays: mostly near the median, occasional longer outliers
	const organic = (median, sigma, min, max) => {
		const value = median * speed().mult * state.slowdown * Math.exp(sigma * gauss());
		return clamp(value, min, max * Math.max(1, state.slowdown));
	};

	// === Network monitor ===

	const RATE_BODY = /too many requests|rate.?limit|zu viele anfragen|try again later|später (noch ?mal|erneut)|bitte warte/i;
	const ERR_BODY = /"(error|errorCode|errorMessage)"\s*:\s*"[^"]+"/i;
	const net = { entries: [], total: 0, ok: 0, c4: 0, c5: 0, rate: 0, errors: 0, listeners: new Set() };

	const notifyNet = (entry, late = false) => net.listeners.forEach((fn) => {
		try {
			fn(entry, late);
		} catch (_e) { }
	});

	const isMutating = (method, url) => isPaybackHost(url) && !['GET', 'HEAD', 'OPTIONS'].includes(method);

	const recordNet = (entry) => {
		if (!isPaybackHost(entry.url)) {
			return;
		}
		const { status } = entry;
		net.total++;
		if (status >= 200 && status < 400) {
			net.ok++;
		} else if (status >= 400 && status < 500) {
			net.c4++;
			if (status === 429) {
				net.rate++;
			}
		} else if (status >= 500) {
			net.c5++;
		} else {
			net.errors++;
		}
		net.entries.push(entry);
		if (net.entries.length > 300) {
			net.entries.splice(0, net.entries.length - 300);
		}
		notifyNet(entry);
	};

	const flagBody = (text, entry) => {
		const sample = String(text || '').slice(0, 6000);
		if (RATE_BODY.test(sample)) {
			entry.flag = 'ratelimit';
			net.rate++;
		} else if (ERR_BODY.test(sample)) {
			entry.flag = 'error';
		}
		return Boolean(entry.flag);
	};

	const inspectFetchBody = async (response, entry) => {
		try {
			if (!/json|text|x-component/i.test(response.headers.get('content-type') || '')) {
				return;
			}
			if (flagBody(await response.text(), entry)) {
				notifyNet(entry, true);
			}
		} catch (_e) { }
	};

	const hookFetch = () => {
		const original = W.fetch;
		if (!original || original[HOOK_MARK]) {
			return;
		}
		const wrapped = async function (input, init) {
			const started = performance.now();
			const method = String(init?.method || (input instanceof W.Request ? input.method : 'GET')).toUpperCase();
			const url = String(input instanceof W.Request ? input.url : input);
			const base = { kind: 'fetch', method, url, mutating: isMutating(method, url) };
			try {
				const response = await original.apply(this, arguments);
				const entry = {
					...base, status: response.status, ms: Math.round(performance.now() - started), t: now(),
					retryAfter: response.headers.get('retry-after')
				};
				recordNet(entry);
				if (entry.mutating) {
					inspectFetchBody(response.clone(), entry);
				}
				return response;
			} catch (err) {
				const ms = Math.round(performance.now() - started);
				recordNet({ ...base, status: 0, ms, t: now(), error: String(err?.message || err) });
				throw err;
			}
		};
		wrapped[HOOK_MARK] = true;
		W.fetch = wrapped;
	};

	const hookXhr = () => {
		const proto = W.XMLHttpRequest.prototype;
		if (proto[HOOK_MARK]) {
			return;
		}
		const { open, send } = proto;
		proto.open = function (method, url) {
			this.__pbcaMeta = { method: String(method || 'GET').toUpperCase(), url: String(url) };
			return open.apply(this, arguments);
		};
		proto.send = function () {
			const meta = this.__pbcaMeta;
			const started = performance.now();
			if (meta) {
				this.addEventListener('loadend', () => {
					const entry = {
						kind: 'xhr', ...meta, status: this.status, ms: Math.round(performance.now() - started), t: now(),
						mutating: isMutating(meta.method, meta.url), retryAfter: null
					};
					try {
						entry.retryAfter = this.getResponseHeader('retry-after');
						if (entry.mutating && typeof this.responseText === 'string') {
							flagBody(this.responseText, entry);
						}
					} catch (_e) { }
					recordNet(entry);
				});
			}
			return send.apply(this, arguments);
		};
		proto[HOOK_MARK] = true;
	};

	hookFetch();
	hookXhr();

	const countLastMinute = (filter = () => true) => {
		const since = now() - 60000;
		return net.entries.filter((e) => e.t >= since && filter(e)).length;
	};

	// === Coupon DOM ===

	const isCouponPage = () => /^\/coupons(\/|$)/.test(location.pathname);

	const isVisible = (el) => {
		if (!el?.isConnected) {
			return false;
		}
		const rect = el.getBoundingClientRect();
		const style = getComputedStyle(el);
		return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
	};

	const idOf = (btn) => /^coupon-button-(.+)-not_activated$/.exec(btn.getAttribute('data-testid') || '')?.[1] ?? null;

	const cardOf = (btn) => btn.closest('[data-testid^="not-activated-coupon-item-"]') ||
		btn.closest('[data-testid^="coupon-"]:not([data-testid^="coupon-button"])') || btn.parentElement;

	const getPending = () => [...document.querySelectorAll(PENDING_SEL)]
		.filter((btn) => /^jetzt aktivieren$/i.test(norm(btn.innerText || btn.textContent)) && isVisible(btn));

	const readCouponProps = (card, id) => {
		try {
			const inner = card.querySelector(`[data-testid="coupon-${id}"]`) || card;
			const fiberKey = Object.keys(inner).find((k) => k.startsWith('__reactFiber$'));
			let fiber = fiberKey ? inner[fiberKey] : null;
			for (let i = 0; i < 30 && fiber; i++, fiber = fiber.return) {
				const coupon = fiber.memoizedProps?.coupon;
				if (coupon && typeof coupon === 'object' && String(coupon.id) === String(id)) {
					return coupon;
				}
			}
		} catch (_e) { }
		return null;
	};

	const couponData = (btn) => {
		const id = idOf(btn);
		const card = cardOf(btn);
		const coupon = card ? readCouponProps(card, id) : null;
		const text = norm(card?.innerText);
		return {
			id,
			coupon,
			partner: coupon?.partnerName || '',
			shortName: coupon?.partnerShortName || '',
			type: coupon?.couponType || (String(id).startsWith('dm_') ? 'dm' : ''),
			label: norm(`${coupon?.label || ''} ${coupon?.description || ''}`) || text.slice(0, 80),
			text
		};
	};

	const excludedBy = (data) => {
		const haystack = lower(`${data.partner} ${data.shortName} ${data.type} ${data.id} ${data.text}`);
		const tokens = settings.exclude.split(/[,;\n]/).map(lower).filter(Boolean);
		return tokens.find((token) => {
			const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
			return new RegExp(`(^|[^a-z0-9äöüß])${escaped}([^a-z0-9äöüß]|$)`, 'i').test(haystack);
		}) ?? null;
	};

	// The page renders two independent column grids; group by x position and alternate between them
	const pickNext = (pending) => {
		const columns = new Map();
		for (const btn of pending) {
			const rect = cardOf(btn).getBoundingClientRect();
			const key = Math.round(rect.left / 40);
			if (!columns.has(key)) {
				columns.set(key, []);
			}
			columns.get(key).push({ btn, top: rect.top });
		}
		const ordered = [...columns.entries()]
			.sort(([a], [b]) => a - b)
			.map(([key, items]) => ({ key, items: items.sort((a, b) => a.top - b.top) }));
		const next = ordered.find((col) => col.key !== state.lastColumn) ?? ordered[0];
		state.lastColumn = next.key;
		return next.items[0].btn;
	};

	const findDialog = () => [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], .MuiDialog-root')]
		.find((d) => isVisible(d) && d.id !== HOST_ID &&
			!d.closest('#onetrust-consent-sdk, #onetrust-pc-sdk, #onetrust-banner-sdk, .MuiPopover-root, .MuiMenu-root')) ?? null;

	const visibleAlerts = () => [...document.querySelectorAll('[role="alert"], .MuiSnackbar-root, .MuiAlert-root')]
		.filter((a) => isVisible(a) && !a.closest('#onetrust-consent-sdk') && norm(a.innerText));

	// Never confirm a replace dialog, always keep the existing coupon
	const handleDialog = async (dialog) => {
		const text = lower(dialog.innerText).slice(0, 300);
		let kind = 'unknown';
		if (/ersetz|austausch|stattdessen|bereits aktiv/.test(text)) {
			kind = 'replace';
		} else if (/zu viele|später|nicht möglich|fehler|error|leider/.test(text)) {
			kind = 'error';
		}
		const buttons = [...dialog.querySelectorAll('button, [role="button"]')].filter(isVisible);
		const find = (re) => buttons.find((b) => re.test(lower(b.innerText || b.getAttribute('aria-label'))));
		const target = find(/abbrechen|behalten|nein|nicht ersetzen|cancel|zurück/) ||
			(kind !== 'replace' ? find(/^ok$|verstanden|schließen|schliessen|close/) : null) ||
			find(/schließen|schliessen|close/);
		await sleep(organic(600, 0.4, 250, 1800));
		if (target) {
			target.click();
		} else {
			document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
		}
		await sleep(organic(500, 0.3, 250, 1200));
		return { kind, text: text.slice(0, 120) };
	};

	// === Savings ===

	const SAVE_CLASS = 'pbca-save';
	const BASE_PERCENT = 0.5;
	const fmtNum = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 1 });
	const fmtEur = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR', maximumFractionDigits: 2 });
	const parseNum = (s) => Number(String(s).replace(/\./g, '').replace(',', '.'));

	const savingsTier = (percent) => {
		if (percent >= 10) {
			return 'hi';
		}
		return percent >= 4 ? 'mid' : 'lo';
	};

	const computeSavings = (coupon) => {
		if (!coupon) {
			return null;
		}
		const label = norm(coupon.label).toUpperCase();
		const orMore = /und mehr/i.test(coupon.description || '');
		const prefix = orMore ? 'ab ' : '';
		const minNote = orMore ? ' "und mehr" heißt: das ist der Mindestwert.' : '';

		const fach = /^(\d+)\s*FACH\b/.exec(label);
		if (fach) {
			const factor = parseNum(fach[1]);
			const percent = factor * BASE_PERCENT;
			if (/\baral\b/i.test(coupon.partnerName || '')) {
				return {
					text: `${prefix}${fmtNum.format(percent)} ct/l`, tier: savingsTier(percent),
					title: `${factor}fach × 1 °P pro 2 Liter = ${fmtNum.format(percent)} ct Ersparnis pro Liter.${minNote}`
				};
			}
			return {
				text: `${prefix}${fmtNum.format(percent)} %`, tier: savingsTier(percent), percent,
				title: `${factor}fach × 0,5 % Basis (1 °P pro 2 €, 1 °P = 1 ct) = ${fmtNum.format(percent)} % vom Einkaufswert, ` +
					`also ${fmtEur.format(percent)} pro 100 €. Basispunkte sind enthalten.${minNote} ` +
					'Einzelne Online-Partner haben eine abweichende Basisrate.'
			};
		}

		const fixed = /^(BIS ZU\s+)?([\d.]+)\s*(?:EXTRA\s*)?°P/.exec(label);
		if (fixed) {
			const [, upTo, points] = fixed;
			const euro = fmtEur.format(parseNum(points) / 100);
			return {
				text: `${upTo ? 'bis ' : ''}${euro}`, tier: 'eur',
				title: `${points} °P = ${euro}, ${upTo ? 'Höchstwert' : 'fester Betrag'} unabhängig vom Einkaufswert.`
			};
		}
		return null;
	};

	const SAVINGS_STYLE = `
		.${SAVE_CLASS} { display: inline-block; margin-left: 6px; padding: 1px 6px; border-radius: 999px; vertical-align: middle;
			font: 700 12px/1.5 -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; white-space: nowrap; cursor: help; }
		.${SAVE_CLASS}.lo { background: #eef2f6; color: #3d4a5c; }
		.${SAVE_CLASS}.mid { background: #e3f4e8; color: #17703a; }
		.${SAVE_CLASS}.hi { background: #17703a; color: #fff; }
		.${SAVE_CLASS}.eur { background: #fff4d6; color: #7a5300; }
		.${SAVE_CLASS}.below { margin: 4px 0 0; }
	`;

	const ensureSavingsStyle = () => {
		if (document.getElementById(`${SAVE_CLASS}-style`)) {
			return;
		}
		const style = document.createElement('style');
		style.id = `${SAVE_CLASS}-style`;
		style.textContent = SAVINGS_STYLE;
		(document.head || document.documentElement).appendChild(style);
	};

	const removeSavingsBadges = () => document.querySelectorAll(`.${SAVE_CLASS}`).forEach((badge) => badge.remove());

	const annotateCoupons = () => {
		if (!settings.showSavings || !isCouponPage()) {
			return;
		}
		ensureSavingsStyle();
		for (const card of document.querySelectorAll('[data-testid^="coupon-"]')) {
			const id = /^coupon-((?:dm_)?\d+)$/.exec(card.getAttribute('data-testid') || '')?.[1];
			const row = id ? card.querySelector(`[data-testid="coupon-headline-${id}"] > div`) : null;
			if (!row || card.querySelector(`.${SAVE_CLASS}`)) {
				continue;
			}
			const savings = computeSavings(readCouponProps(card, id));
			if (!savings) {
				continue;
			}
			const badge = document.createElement('span');
			badge.className = `${SAVE_CLASS} ${savings.tier}`;
			badge.textContent = savings.text;
			badge.title = savings.title;
			row.appendChild(badge);
			// The label row is a fixed-width nowrap box with ellipsis; long labels push the badge out of sight
			if (row.scrollWidth > row.clientWidth + 1) {
				badge.classList.add('below');
				row.parentElement.appendChild(badge);
			}
		}
	};

	// Throttled rather than debounced: the ad carousel mutates the page continuously
	let annotateTimer = 0;
	const scheduleAnnotate = () => {
		if (annotateTimer) {
			return;
		}
		annotateTimer = setTimeout(() => {
			annotateTimer = 0;
			try {
				annotateCoupons();
			} catch (err) {
				console.warn('[PBCA] savings', err);
			}
		}, 300);
	};

	// === Human-like interaction ===

	const sleep = async (ms) => {
		let end = now() + ms;
		while (now() < end) {
			if (state.stopReq) {
				return;
			}
			if (state.paused) {
				state.phase = 'pausiert';
				await tick(200);
				end += 200;
				continue;
			}
			await tick(Math.min(150, end - now()));
		}
	};

	const dispatchMouse = (el, type, extra = {}) => {
		const rect = el.getBoundingClientRect();
		const opts = {
			// view must be the real Window: with @grant the sandbox `window` is a proxy and the event constructor throws
			bubbles: true, cancelable: true, composed: true, view: W, button: 0, pointerType: 'mouse', isPrimary: true,
			clientX: rect.left + rect.width * rand(0.3, 0.7), clientY: rect.top + rect.height * rand(0.3, 0.7), ...extra
		};
		const Ctor = type.startsWith('pointer') && W.PointerEvent ? W.PointerEvent : W.MouseEvent;
		el.dispatchEvent(new Ctor(type, opts));
	};

	const humanScrollTo = async (el) => {
		const rect = el.getBoundingClientRect();
		if (rect.top > 80 && rect.bottom < window.innerHeight - 80) {
			return;
		}
		el.scrollIntoView({ behavior: 'smooth', block: Math.random() < 0.7 ? 'center' : 'nearest' });
		await sleep(organic(520, 0.35, 180, 1600));
		if (Math.random() < 0.12) {
			window.scrollBy({ top: randInt(-140, 140), behavior: 'smooth' });
			await sleep(organic(400, 0.4, 150, 1200));
			el.scrollIntoView({ behavior: 'smooth', block: 'center' });
			await sleep(organic(350, 0.3, 150, 900));
		}
	};

	const humanHover = async (el) => {
		['pointerover', 'pointerenter', 'mouseover', 'mouseenter'].forEach((type) => dispatchMouse(el, type));
		for (let i = 0, moves = randInt(1, 4); i < moves; i++) {
			dispatchMouse(el, 'pointermove');
			dispatchMouse(el, 'mousemove');
			await sleep(rand(25, 90));
		}
		await sleep(organic(240, 0.4, 70, 900));
	};

	const humanClick = async (el) => {
		dispatchMouse(el, 'pointerdown', { buttons: 1 });
		dispatchMouse(el, 'mousedown', { buttons: 1 });
		try {
			el.focus({ preventScroll: true });
		} catch (_e) { }
		await sleep(rand(55, 160));
		dispatchMouse(el, 'pointerup');
		dispatchMouse(el, 'mouseup');
		el.click();
	};

	const markCard = (btn, on) => {
		const card = cardOf(btn);
		if (!card) {
			return;
		}
		card.style.outline = on ? '3px solid #1f6feb' : '';
		card.style.outlineOffset = on ? '2px' : '';
	};

	// === Engine ===

	const freshRunState = () => ({
		running: false, paused: false, stopReq: false, phase: 'bereit', current: null,
		activated: 0, skipped: 0, failed: 0, retries: 0, wouldActivate: 0,
		done: new Map(), attempts: new Map(), activationTimes: [],
		startedAt: 0, totalAtStart: 0, rateHits: 0, slowdown: 1, consecOk: 0, consecFail: 0,
		backoffUntil: 0, sinceStart: 0, nextBreakAt: 0, nextLongBreakAt: 0, lastColumn: null
	});
	const state = freshRunState();

	const logLines = [];
	let logSeq = 0;
	const log = (msg, level = 'info') => {
		logSeq++;
		logLines.push({ t: new Date().toLocaleTimeString('de-DE'), msg, level });
		if (logLines.length > 150) {
			logLines.splice(0, logLines.length - 150);
		}
		(level === 'err' ? console.warn : console.log)('[PBCA]', msg);
		ui.render();
	};

	const netErrorSince = (since) => {
		for (let i = net.entries.length - 1; i >= 0; i--) {
			const e = net.entries[i];
			if (e.t < since) {
				break;
			}
			if (!e.mutating) {
				continue;
			}
			if ([429, 403, 503].includes(e.status) || e.flag === 'ratelimit') {
				return { e, type: 'ratelimit' };
			}
			if (e.status >= 500 || e.status === 0) {
				return { e, type: 'server' };
			}
			if (e.status >= 400 || e.flag === 'error') {
				return { e, type: 'client' };
			}
		}
		return null;
	};

	const awaitResult = async (id, since, alertsBefore, timeoutMs) => {
		let missing = 0;
		while (now() - since < timeoutMs) {
			if (state.stopReq) {
				return { r: 'stopped' };
			}
			const dialog = findDialog();
			if (dialog) {
				return { r: 'dialog', dialog };
			}
			const netError = netErrorSince(since);
			if (netError) {
				return { r: 'net', netError };
			}
			const activated = document.querySelector(`[data-testid="activated-coupon-item-${id}"]`) ||
				document.querySelector(`button[data-testid^="coupon-button-${id}-"]:not([data-testid$="-not_activated"])`);
			if (activated) {
				return { r: 'ok' };
			}
			if (document.querySelector(`button[data-testid="coupon-button-${id}-not_activated"]`)) {
				missing = 0;
			} else if (++missing >= 3) {
				return { r: 'ok', note: 'Button verschwunden' };
			}
			const alert = visibleAlerts().find((a) => !alertsBefore.has(a));
			const alertText = alert ? lower(alert.innerText) : '';
			if (/zu viele|später|fehler|nicht möglich|leider|error/.test(alertText)) {
				return { r: 'alert', text: alertText.slice(0, 120) };
			}
			await tick(140);
		}
		return { r: 'timeout' };
	};

	const backoff = async (reason, retryAfter) => {
		state.rateHits++;
		state.slowdown = Math.min(state.slowdown * 1.6, 4);
		let ms = Math.min(30000 * 2 ** (state.rateHits - 1), 600000) * rand(0.85, 1.3);
		const retrySec = parseInt(retryAfter, 10);
		if (Number.isFinite(retrySec) && retrySec > 0) {
			ms = Math.max(ms, retrySec * 1000 + rand(2000, 6000));
		}
		state.backoffUntil = now() + ms;
		state.phase = 'Rate-Limit Pause';
		log(`Rate-Limit/Schutz erkannt (${reason}). Warte ${fmtMs(ms)}, Bremse jetzt x${state.slowdown.toFixed(2)}.`, 'warn');
		await sleep(ms);
		state.backoffUntil = 0;
	};

	const throttleCap = async () => {
		const cap = speed().cap / state.slowdown;
		const since = now() - 60000;
		state.activationTimes = state.activationTimes.filter((t) => t >= since);
		if (state.activationTimes.length < cap) {
			return;
		}
		const wait = state.activationTimes[0] + 60000 - now() + rand(1500, 5000);
		state.phase = 'Drossel';
		log(`Drossel: ${state.activationTimes.length}/${Math.floor(cap)} pro Minute erreicht, warte ${fmtMs(wait)}.`);
		await sleep(wait);
	};

	const maybeBreak = async () => {
		if (state.sinceStart >= state.nextLongBreakAt) {
			const ms = organic(26000, 0.35, 12000, 70000);
			state.phase = 'längere Pause';
			log(`Längere Pause ${fmtMs(ms)}.`);
			await sleep(ms);
			state.nextLongBreakAt = state.sinceStart + randInt(45, 85);
			state.nextBreakAt = state.sinceStart + randInt(7, 16);
		} else if (state.sinceStart >= state.nextBreakAt) {
			const ms = organic(5500, 0.45, 2200, 20000);
			state.phase = 'kurze Pause';
			log(`Kurze Pause ${fmtMs(ms)}.`);
			await sleep(ms);
			state.nextBreakAt = state.sinceStart + randInt(7, 16);
		}
	};

	const onSuccess = async (id, name, note) => {
		state.done.set(id, 'ok');
		state.activated++;
		state.sinceStart++;
		state.activationTimes.push(now());
		state.consecOk++;
		state.consecFail = 0;
		allTime.activated++;
		saveStats();
		if (state.consecOk % 15 === 0 && state.slowdown > 1) {
			state.slowdown = Math.max(1, state.slowdown / 1.25);
		}
		log(`Aktiviert: ${name}${note ? ` (${note})` : ''}`, 'ok');
		await sleep(organic(650, 0.5, 180, 3200));
		await maybeBreak();
	};

	// Returns true if the coupon is finished (skipped), false if it should count as a failed attempt
	const onFailure = async (result, id, name, attempt) => {
		state.consecOk = 0;
		if (result.r === 'dialog') {
			const dialog = await handleDialog(result.dialog);
			if (dialog.kind === 'replace') {
				state.done.set(id, 'replace');
				state.skipped++;
				log(`Übersprungen, würde anderen Coupon ersetzen: ${name}`, 'warn');
				return true;
			}
			log(`Dialog: "${dialog.text}"`, 'warn');
			if (dialog.kind === 'error') {
				await backoff('Fehlerdialog');
			}
		} else if (result.r === 'net') {
			const { e, type } = result.netError;
			log(`HTTP ${e.status || 'ERR'} bei ${e.method} ${shortUrl(e.url)}${e.flag ? ` [${e.flag}]` : ''}`, 'err');
			if (type === 'ratelimit') {
				await backoff(`HTTP ${e.status}${e.flag ? ` ${e.flag}` : ''}`, e.retryAfter);
			} else {
				await sleep(organic(4000 * attempt, 0.3, 2000, 30000));
			}
		} else if (result.r === 'alert') {
			log(`Hinweis von PAYBACK: "${result.text}"`, 'warn');
			if (/zu viele|später/.test(result.text)) {
				await backoff('Hinweis');
			} else {
				await sleep(organic(3500 * attempt, 0.3, 1500, 20000));
			}
		} else {
			log(`Keine Bestätigung nach 10s: ${name}`, 'warn');
			await sleep(organic(3000 * attempt, 0.35, 1500, 20000));
		}
		return false;
	};

	const processCoupon = async (btn) => {
		const data = couponData(btn);
		const { id } = data;
		const savings = computeSavings(data.coupon);
		const name = `${data.partner || '?'}: ${data.label}`.slice(0, 70) + (savings ? ` [${savings.text}]` : '');
		state.current = name;

		const excluded = excludedBy(data);
		if (excluded) {
			state.done.set(id, 'excluded');
			state.skipped++;
			log(`Übersprungen (Filter "${excluded}"): ${name}`);
			return 'continue';
		}

		await throttleCap();
		state.phase = 'aktiviere';
		await humanScrollTo(btn);
		if (state.stopReq) {
			return 'stop';
		}
		if (!btn.isConnected) {
			return 'continue';
		}
		markCard(btn, true);
		await humanHover(btn);
		await sleep(organic(850, 0.5, 220, 4200));
		if (state.stopReq) {
			markCard(btn, false);
			return 'stop';
		}

		if (settings.dryRun) {
			state.done.set(id, 'dry');
			state.wouldActivate++;
			state.sinceStart++;
			log(`[Trockenlauf] würde aktivieren: ${name}`);
			await sleep(organic(250, 0.4, 80, 900));
			markCard(btn, false);
			return 'continue';
		}

		const alertsBefore = new Set(visibleAlerts());
		const since = now();
		await humanClick(btn);
		const result = await awaitResult(id, since, alertsBefore, 10000);
		markCard(btn, false);
		const attempt = (state.attempts.get(id) || 0) + 1;
		state.attempts.set(id, attempt);

		if (result.r === 'stopped') {
			return 'stop';
		}
		if (result.r === 'ok') {
			await onSuccess(id, name, result.note);
			return 'continue';
		}
		if (await onFailure(result, id, name, attempt)) {
			return 'continue';
		}

		state.consecFail++;
		if (attempt >= 3) {
			state.done.set(id, 'failed');
			state.failed++;
			log(`Aufgegeben nach ${attempt} Versuchen: ${name}`, 'err');
		} else {
			state.retries++;
		}
		if (state.consecFail >= 6) {
			log('6 Fehlschläge in Folge, Notbremse. Später erneut starten.', 'err');
			return 'stop';
		}
		if (state.rateHits >= 4) {
			log('Wiederholt Rate-Limit, Notbremse. Besser in 30+ Minuten weitermachen.', 'err');
			return 'stop';
		}
		return 'continue';
	};

	const run = async () => {
		if (state.running) {
			return;
		}
		if (!isCouponPage()) {
			log('Nicht auf payback.de/coupons.', 'err');
			return;
		}
		Object.assign(state, freshRunState(), {
			running: true, phase: 'läuft', startedAt: now(),
			nextBreakAt: randInt(7, 16), nextLongBreakAt: randInt(45, 85)
		});
		state.totalAtStart = getPending().length;
		allTime.runs++;
		saveStats();
		log(`Start (${settings.dryRun ? 'Trockenlauf' : 'scharf'}, Stufe ${settings.level}). Offen: ${state.totalAtStart}.`);

		let emptyRounds = 0;
		try {
			while (!state.stopReq) {
				if (!isCouponPage()) {
					log('Seite verlassen, stoppe.', 'warn');
					break;
				}
				if (settings.maxPerRun > 0 && state.activated + state.wouldActivate >= settings.maxPerRun) {
					log(`Maximum pro Lauf (${settings.maxPerRun}) erreicht.`);
					break;
				}
				const pending = getPending().filter((btn) => !state.done.has(idOf(btn)));
				if (!pending.length) {
					if (++emptyRounds >= 3) {
						log('Keine weiteren Coupons gefunden.');
						break;
					}
					state.phase = 'suche weitere';
					window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
					await sleep(organic(1800, 0.3, 900, 4000));
					continue;
				}
				emptyRounds = 0;
				if (await processCoupon(pickNext(pending)) === 'stop') {
					break;
				}
			}
		} catch (err) {
			log(`Unerwarteter Fehler: ${err?.message || err}`, 'err');
			console.error(err);
		} finally {
			const dry = settings.dryRun ? `, würde aktivieren ${state.wouldActivate}` : '';
			log(`Ende. Aktiviert ${state.activated}${dry}, übersprungen ${state.skipped}, Fehler ${state.failed}, ` +
				`Dauer ${fmtMs(now() - state.startedAt)}.`, 'ok');
			Object.assign(state, { running: false, paused: false, stopReq: false, phase: 'bereit', current: null });
			ui.render();
		}
	};

	const stop = () => {
		if (!state.running) {
			return;
		}
		Object.assign(state, { stopReq: true, paused: false, phase: 'stoppe' });
		log('Stopp angefordert.');
	};

	const togglePause = () => {
		if (!state.running) {
			return;
		}
		state.paused = !state.paused;
		state.phase = state.paused ? 'pausiert' : 'läuft';
		log(state.paused ? 'Pausiert.' : 'Fortgesetzt.');
	};

	const changeLevel = (delta) => {
		const next = clamp(settings.level + delta, 1, SPEED_LEVELS.length);
		if (next === settings.level) {
			return;
		}
		settings.level = next;
		saveSettings();
		log(`Tempo: Stufe ${next} (x${speed().mult.toFixed(2)}, max ${speed().cap}/min)`);
	};

	// === UI ===

	const STYLES = `
		:host { all: initial; }
		* { box-sizing: border-box; }
		[hidden] { display: none !important; }
		.p { position: fixed; left: 16px; bottom: 16px; width: 320px; z-index: 2147483000; overflow: hidden;
			font: 12px/1.4 -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; color: #e6edf3;
			background: rgba(13,17,23,.96); border: 1px solid #30363d; border-radius: 10px; box-shadow: 0 8px 28px rgba(0,0,0,.35); }
		.h { display: flex; align-items: center; gap: 8px; padding: 8px 10px; background: #161b22; border-bottom: 1px solid #30363d; user-select: none; }
		.dot { width: 8px; height: 8px; border-radius: 50%; background: #6e7681; flex: none; }
		.dot.run { background: #3fb950; box-shadow: 0 0 0 3px rgba(63,185,80,.2); }
		.dot.pause { background: #d29922; }
		.dot.warn { background: #f85149; }
		.t { font-weight: 600; flex: 1; }
		.ph { color: #8b949e; font-size: 11px; }
		.ib { background: none; border: 0; color: #8b949e; cursor: pointer; font-size: 14px; padding: 0 2px; }
		.ib:hover { color: #e6edf3; }
		.b { padding: 10px; }
		.g { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; margin-bottom: 8px; }
		.s { background: #161b22; border: 1px solid #21262d; border-radius: 6px; padding: 5px 7px; }
		.s .k { color: #8b949e; font-size: 10px; text-transform: uppercase; letter-spacing: .04em; }
		.s .v { font-size: 15px; font-weight: 600; font-variant-numeric: tabular-nums; }
		.v.ok { color: #3fb950; } .v.err { color: #f85149; } .v.warn { color: #d29922; }
		.bar { height: 6px; background: #21262d; border-radius: 3px; overflow: hidden; margin: 2px 0 8px; }
		.bar i { display: block; height: 100%; width: 0; background: #1f6feb; transition: width .3s; }
		.cur { color: #8b949e; font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-bottom: 8px; min-height: 15px; }
		.row { display: flex; gap: 6px; margin-bottom: 8px; }
		button.a { flex: 1; border: 1px solid #30363d; background: #21262d; color: #e6edf3; border-radius: 6px; padding: 6px 8px;
			font: inherit; font-weight: 600; cursor: pointer; }
		button.a:hover:not(:disabled) { border-color: #8b949e; }
		button.a:disabled { opacity: .45; cursor: not-allowed; }
		button.go { background: #238636; border-color: #2ea043; }
		button.st { background: #8e1519; border-color: #da3633; }
		.spd { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; background: #161b22; border: 1px solid #21262d;
			border-radius: 6px; padding: 4px 6px; }
		.spd .lbl { color: #8b949e; font-size: 10px; text-transform: uppercase; letter-spacing: .04em; }
		.spd .val { flex: 1; text-align: center; font-variant-numeric: tabular-nums; }
		.spd .val b { font-size: 14px; }
		.spd .val span { color: #8b949e; font-size: 11px; }
		.spd button { width: 28px; height: 24px; border: 1px solid #30363d; background: #21262d; color: #e6edf3; border-radius: 5px;
			font: 600 15px/1 inherit; cursor: pointer; }
		.spd button:hover:not(:disabled) { border-color: #8b949e; }
		.spd button:disabled { opacity: .35; cursor: not-allowed; }
		.pips { display: flex; gap: 2px; margin-top: 3px; justify-content: center; }
		.pips i { width: 9px; height: 3px; border-radius: 2px; background: #30363d; }
		.pips i.on { background: #1f6feb; }
		.net, .log { font: 11px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background: #0d1117;
			border: 1px solid #21262d; border-radius: 6px; padding: 5px 7px; }
		.net { color: #8b949e; margin-bottom: 8px; }
		.net .l, .log div { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
		.c2 { color: #3fb950; } .c4 { color: #d29922; } .c5 { color: #f85149; }
		.log { height: 120px; overflow-y: auto; }
		.log .ok { color: #3fb950; } .log .warn { color: #d29922; } .log .err { color: #f85149; } .log .ts { color: #6e7681; }
		details { margin-bottom: 8px; } summary { cursor: pointer; color: #8b949e; margin-bottom: 6px; }
		label { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; color: #c9d1d9; }
		input[type=number], textarea { background: #0d1117; color: #e6edf3; border: 1px solid #30363d; border-radius: 5px; font: inherit; padding: 3px 6px; }
		textarea { width: 100%; height: 44px; resize: vertical; }
		input[type=number] { width: 70px; }
		.hint { color: #6e7681; font-size: 10.5px; margin-top: -2px; margin-bottom: 6px; }
		.ft { display: flex; justify-content: space-between; color: #6e7681; font-size: 10.5px; margin-top: 6px; }
		.mini { position: fixed; left: 16px; bottom: 16px; z-index: 2147483000; display: flex; align-items: center; gap: 8px; cursor: pointer;
			background: rgba(13,17,23,.96); color: #e6edf3; border: 1px solid #30363d; border-radius: 999px; padding: 6px 12px;
			font: 600 12px -apple-system, "Segoe UI", Roboto, sans-serif; box-shadow: 0 6px 20px rgba(0,0,0,.3); }
	`;

	const TEMPLATE = `
		<div class="mini" data-r="mini" hidden><span class="dot" data-r="dot2"></span><span data-r="miniTxt">PAYBACK</span></div>
		<div class="p" data-r="panel">
			<div class="h"><span class="dot" data-r="dot"></span><span class="t">PAYBACK Aktivierer</span>
				<span class="ph" data-r="phase"></span><button class="ib" data-r="min" title="Minimieren">&#8211;</button></div>
			<div class="b">
				<div class="g">
					<div class="s"><div class="k">Offen</div><div class="v" data-r="open">0</div></div>
					<div class="s"><div class="k" data-r="actK">Aktiviert</div><div class="v ok" data-r="act">0</div></div>
					<div class="s"><div class="k">Übersprungen</div><div class="v" data-r="skip">0</div></div>
					<div class="s"><div class="k">Fehler</div><div class="v err" data-r="fail">0</div></div>
					<div class="s"><div class="k">Retries</div><div class="v warn" data-r="retry">0</div></div>
					<div class="s"><div class="k">Req/min</div><div class="v" data-r="rpm">0</div></div>
					<div class="s"><div class="k">Laufzeit</div><div class="v" data-r="dur">–</div></div>
					<div class="s"><div class="k">Rest ca.</div><div class="v" data-r="eta">–</div></div>
					<div class="s"><div class="k">Bremse</div><div class="v" data-r="brake">x1.00</div></div>
				</div>
				<div class="bar"><i data-r="bar"></i></div>
				<div class="cur" data-r="cur"></div>
				<div class="spd">
					<span class="lbl">Tempo</span>
					<button data-r="slower" title="Langsamer">&#8722;</button>
					<div class="val"><b data-r="lvl"></b> <span data-r="lvlInfo"></span><div class="pips" data-r="pips"></div></div>
					<button data-r="faster" title="Schneller">+</button>
				</div>
				<div class="row">
					<button class="a go" data-r="start">Start</button>
					<button class="a" data-r="pause" disabled>Pause</button>
					<button class="a st" data-r="stop" disabled>Stopp</button>
				</div>
				<details data-r="det"><summary>Einstellungen</summary>
					<label>Ersparnis an Coupons anzeigen <input type="checkbox" data-r="savings"></label>
					<label>Trockenlauf (nichts klicken) <input type="checkbox" data-r="dry"></label>
					<label>Max. pro Lauf (0 = alle) <input type="number" min="0" step="1" data-r="max"></label>
					<div>Partner ausschließen</div>
					<textarea data-r="excl" placeholder="z.B. dm, edeka, amazon"></textarea>
					<div class="hint">Kommagetrennt, matcht Partnername und Coupontext als ganzes Wort.</div>
				</details>
				<div class="net" data-r="net"></div>
				<div class="log" data-r="log"></div>
				<div class="ft"><span data-r="all"></span><span>v${VERSION} · Alt+Shift+A</span></div>
			</div>
		</div>`;

	const ui = {
		host: null,
		els: {},
		lastLogLen: -1,
		queued: false,
		openCount: 0,
		openAt: 0,

		mount() {
			if (this.host?.isConnected || !document.body) {
				return;
			}
			this.host = document.createElement('div');
			this.host.id = HOST_ID;
			const root = this.host.attachShadow({ mode: 'open' });
			const style = document.createElement('style');
			style.textContent = STYLES;
			const wrap = document.createElement('div');
			wrap.innerHTML = TEMPLATE;
			root.append(style, wrap);
			this.els = Object.fromEntries([...wrap.querySelectorAll('[data-r]')].map((el) => [el.dataset.r, el]));
			this.bind(root);
			document.body.appendChild(this.host);
			this.lastLogLen = -1;
			this.render();
		},

		bind(root) {
			const e = this.els;
			e.start.onclick = () => run();
			e.stop.onclick = () => stop();
			e.pause.onclick = () => togglePause();
			e.slower.onclick = (ev) => changeLevel(ev.shiftKey ? -3 : -1);
			e.faster.onclick = (ev) => changeLevel(ev.shiftKey ? 3 : 1);
			e.min.onclick = () => this.setCollapsed(true);
			e.mini.onclick = () => this.setCollapsed(false);
			e.dry.checked = settings.dryRun;
			e.savings.checked = settings.showSavings;
			e.savings.onchange = () => {
				settings.showSavings = e.savings.checked;
				saveSettings();
				if (settings.showSavings) {
					annotateCoupons();
				} else {
					removeSavingsBadges();
				}
			};
			e.dry.onchange = () => {
				settings.dryRun = e.dry.checked;
				saveSettings();
			};
			e.max.value = settings.maxPerRun;
			e.max.onchange = () => {
				settings.maxPerRun = Math.max(0, parseInt(e.max.value, 10) || 0);
				e.max.value = settings.maxPerRun;
				saveSettings();
			};
			e.excl.value = settings.exclude;
			e.excl.oninput = () => {
				settings.exclude = e.excl.value;
				saveSettings();
			};
			e.det.open = Boolean(settings.showSettings);
			e.det.ontoggle = () => {
				settings.showSettings = e.det.open;
				saveSettings();
			};
			e.pips.innerHTML = SPEED_LEVELS.map(() => '<i></i>').join('');
			// Keep typing in the panel from triggering page shortcuts
			['keydown', 'keyup', 'keypress'].forEach((type) => root.addEventListener(type, (ev) => ev.stopPropagation()));
		},

		setCollapsed(value) {
			settings.collapsed = value;
			saveSettings();
			this.render();
		},

		unmount() {
			this.host?.remove();
			this.host = null;
			this.els = {};
		},

		render() {
			if (this.queued) {
				return;
			}
			this.queued = true;
			requestAnimationFrame(() => {
				this.queued = false;
				try {
					this.draw();
				} catch (err) {
					console.warn('[PBCA] render', err);
				}
			});
		},

		draw() {
			const e = this.els;
			if (!e.panel) {
				return;
			}
			if (now() - this.openAt > 800) {
				this.openCount = isCouponPage() ? getPending().length : 0;
				this.openAt = now();
			}
			const open = this.openCount;
			const inBackoff = state.backoffUntil > now();
			let dotClass = 'dot';
			if (inBackoff) {
				dotClass += ' warn';
			} else if (state.paused) {
				dotClass += ' pause';
			} else if (state.running) {
				dotClass += ' run';
			}
			e.dot.className = dotClass;
			e.dot2.className = dotClass;
			e.panel.hidden = settings.collapsed;
			e.mini.hidden = !settings.collapsed;
			const doneCount = state.activated + state.wouldActivate;
			e.miniTxt.textContent = state.running ? `PAYBACK ${doneCount} aktiv · ${open} offen` : `PAYBACK · ${open} offen`;
			if (settings.collapsed) {
				return;
			}

			const showDry = settings.dryRun && state.wouldActivate > 0;
			const duration = state.running ? now() - state.startedAt : 0;
			const processed = doneCount + state.failed;
			e.phase.textContent = inBackoff ? `Pause ${fmtMs(state.backoffUntil - now())}` : state.phase;
			e.open.textContent = open;
			e.actK.textContent = showDry ? 'Würde akt.' : 'Aktiviert';
			e.act.textContent = showDry ? state.wouldActivate : state.activated;
			e.skip.textContent = state.skipped;
			e.fail.textContent = state.failed;
			e.retry.textContent = state.retries;
			e.rpm.textContent = countLastMinute();
			e.rpm.title = `Davon schreibend: ${countLastMinute((x) => x.mutating)}`;
			e.brake.textContent = `x${state.slowdown.toFixed(2)}`;
			e.brake.title = 'Zusätzliche Verlangsamung nach Rate-Limit-Treffern';
			e.dur.textContent = state.running ? fmtMs(duration) : '–';
			e.eta.textContent = state.running && processed > 2 ? fmtMs(duration / processed * open) : '–';
			e.bar.style.width = `${clamp(state.done.size / Math.max(1, state.totalAtStart) * 100, 0, 100)}%`;
			e.cur.textContent = state.current ? `Aktuell: ${state.current}` : '';

			const { mult, cap } = speed();
			e.lvl.textContent = `Stufe ${settings.level}/${SPEED_LEVELS.length}`;
			e.lvlInfo.textContent = `x${mult.toFixed(2)} · max ${cap}/min`;
			[...e.pips.children].forEach((pip, i) => pip.classList.toggle('on', i < settings.level));
			e.slower.disabled = settings.level <= 1;
			e.faster.disabled = settings.level >= SPEED_LEVELS.length;

			e.start.disabled = state.running || !isCouponPage();
			e.start.textContent = settings.dryRun ? 'Trockenlauf' : 'Start';
			e.pause.disabled = !state.running;
			e.pause.textContent = state.paused ? 'Weiter' : 'Pause';
			e.stop.disabled = !state.running;

			this.drawNet();
			this.drawLog();
			e.all.textContent = `Gesamt: ${allTime.activated} aktiviert`;
		},

		drawNet() {
			const statusClass = (s) => {
				if (s >= 500 || s === 0) {
					return 'c5';
				}
				return s >= 400 ? 'c4' : 'c2';
			};
			const recent = net.entries.filter((x) => x.mutating || x.status >= 400 || x.status === 0).slice(-4);
			const lines = recent.length ? recent.map((x) => `<div class="l"><span class="${statusClass(x.status)}">${x.status || 'ERR'}</span> ` +
				`${escapeHtml(x.method)} ${escapeHtml(shortUrl(x.url))} ${x.ms}ms${x.flag ? ` [${x.flag}]` : ''}</div>`).join('')
				: '<div class="l">noch keine schreibenden Requests</div>';
			this.els.net.innerHTML = `<div>Netz: ${net.total} req · <span class="c2">${net.ok} ok</span> · ` +
				`<span class="c4">${net.c4} 4xx</span> · <span class="c5">${net.c5} 5xx</span> · RL ${net.rate}</div>${lines}`;
		},

		drawLog() {
			const box = this.els.log;
			// Sequence instead of length: the list is capped, so its length stops changing once it is full
			if (logSeq === this.lastLogLen) {
				return;
			}
			const atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 8;
			box.innerHTML = logLines.map((l) =>
				`<div class="${l.level}" title="${escapeHtml(l.msg)}"><span class="ts">${l.t}</span> ${escapeHtml(l.msg)}</div>`).join('');
			if (atBottom || this.lastLogLen < 0) {
				box.scrollTop = box.scrollHeight;
			}
			this.lastLogLen = logSeq;
		}
	};

	// === Init ===

	net.listeners.add((entry, late) => {
		if (late && entry.flag) {
			log(`Antwort markiert [${entry.flag}]: ${entry.method} ${shortUrl(entry.url)}`, 'warn');
		}
		ui.render();
	});

	const handleHotkey = (ev) => {
		if (ev.altKey && ev.shiftKey && ev.code === 'KeyA') {
			ev.preventDefault();
			if (state.running) {
				stop();
			} else {
				run();
			}
		}
	};
	window.addEventListener('keydown', handleHotkey, true);

	// Next.js client routing: show the panel only on /coupons
	let readyLogged = false;
	const syncRoute = () => {
		if (isCouponPage()) {
			ui.mount();
			if (!readyLogged && ui.openCount > 0) {
				readyLogged = true;
				log(`Bereit. ${ui.openCount} Coupons offen.`);
			}
		} else if (!state.running) {
			ui.unmount();
		}
		ui.render();
	};

	const boot = () => {
		syncRoute();
		setInterval(syncRoute, 1000);
		new MutationObserver(scheduleAnnotate).observe(document.body, { childList: true, subtree: true });
		scheduleAnnotate();
	};

	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', boot, { once: true });
	} else {
		boot();
	}
})();
