// ==UserScript==
// @name         1110101 · Bosch eBike Connect Toolkit
// @namespace    1110101
// @version      1.1.0
// @description  Batch export all Bosch eBike Connect activities as GPX, TCX, CSV or JSON into one ZIP, with pause, cancel and retries
// @author       1110101@oczc.de
// @match        https://www.ebike-connect.com/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=ebike-connect.com
// @grant        GM_addStyle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @require      https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js#sha256=acc7e41455a80765b5fd9c7ee1b8078a6d160bbbca455aeae854de65c947d59e
// @run-at       document-idle
// @noframes
// @license      MIT
// @downloadURL  https://raw.githubusercontent.com/1110101/tampermonkey_personal_scripts/main/Bosch%20eBike%20Connect%20Toolkit.user.js
// @updateURL    https://raw.githubusercontent.com/1110101/tampermonkey_personal_scripts/main/Bosch%20eBike%20Connect%20Toolkit.user.js
// ==/UserScript==

/* global JSZip */

/*
 * CHANGELOG
 *
 * v1.1.0
 * - Moved into the repository and aligned with the project code style
 * - ZIP is DEFLATE-compressed now, JSZip is pinned with an integrity hash
 * - Cancel aborts running requests and still saves a partial ZIP, pause no longer polls
 * - Retries only network errors, 429 and 5xx, honors Retry-After
 * - Trips are de-duplicated across pages, timezone follows each trip's date (DST)
 * - Format, ZIP and delay are remembered, closing the tab during an export asks first
 *
 * v1.0.0
 * - Batch export of all activities as GPX, TCX, CSV or JSON, optionally packed as ZIP
 */

(function () {
	'use strict';

	// --- Constants ---

	const LOG_PREFIX = '[Bosch Toolkit]';
	const API_BASE = '/ebikeconnect/api';
	const HEADERS_ENDPOINT = `${API_BASE}/portal/activities/trip/headers`;
	const REQUEST_HEADERS = {
		'protect-from': 'CSRF',
		accept: 'application/vnd.ebike-connect.com.v4+json, application/json, */*'
	};
	const PAGE_SIZE = 50;
	const MAX_ATTEMPTS = 3;
	const RETRY_BASE_MS = 1000;
	const RATE_LIMIT_BASE_MS = 2000;
	const MIN_DELAY_MS = 100;
	const MAX_DELAY_MS = 3000;
	const LOG_LIMIT = 300;
	const URL_REVOKE_DELAY = 10000;
	const STORE_SETTINGS = 'settings';
	const DEFAULT_SETTINGS = { format: 'gpx', packZip: true, delayMs: 350 };

	// The portal expects the timezone as minutes east of UTC
	const FORMATS = {
		gpx: {
			label: 'GPX (GPS track)',
			mime: 'application/gpx+xml',
			buildUrl: (id, tz) => `${API_BASE}/gpx/export/trip/${id}?timezone=${tz}`
		},
		tcx: {
			label: 'TCX (power, cadence)',
			mime: 'application/vnd.garmin.tcx+xml',
			buildUrl: (id, tz) => `${API_BASE}/activities/trip/${id}/export/tcx?timezone=${tz}`
		},
		csv: {
			label: 'CSV (summary table)',
			mime: 'text/csv',
			buildUrl: (id, tz) => `${API_BASE}/activities/trip/${id}/export/csv?timezone=${tz}`
		},
		json: {
			label: 'JSON (full telemetry)',
			mime: 'application/json',
			buildUrl: id => `${API_BASE}/activities/trip/details/${id}`
		}
	};

	// --- State ---

	const settings = loadSettings();
	const run = { isRunning: false, controller: null, pauseGate: null, releasePause: null };
	const ui = {};

	function loadSettings() {
		const stored = { ...DEFAULT_SETTINGS, ...GM_getValue(STORE_SETTINGS, {}) };
		return {
			format: stored.format in FORMATS ? stored.format : DEFAULT_SETTINGS.format,
			packZip: Boolean(stored.packZip),
			delayMs: clampDelay(stored.delayMs)
		};
	}

	function clampDelay(value) {
		const delay = Number(value);
		if (!Number.isFinite(delay)) {
			return DEFAULT_SETTINGS.delayMs;
		}
		return Math.min(MAX_DELAY_MS, Math.max(MIN_DELAY_MS, delay));
	}

	// --- Utilities ---

	const pad = value => String(value).padStart(2, '0');

	function formatDate(timestamp) {
		const date = new Date(Number(timestamp));
		return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
	}

	const sanitizeFilename = name => (name || 'Trip').replace(/[/\\?%*:|"<>]/g, '_').trim().slice(0, 80);

	// Offset at the trip's own date, so summer and winter rides both get the right local times
	const getTimezoneOffset = timestamp => -new Date(Number(timestamp)).getTimezoneOffset();

	function sleep(ms, signal) {
		return new Promise((resolve, reject) => {
			if (signal?.aborted) {
				reject(signal.reason);
				return;
			}
			const onAbort = () => {
				clearTimeout(timer);
				reject(signal.reason);
			};
			const timer = setTimeout(() => {
				signal?.removeEventListener('abort', onAbort);
				resolve();
			}, ms);
			signal?.addEventListener('abort', onAbort, { once: true });
		});
	}

	function saveBlob(blob, filename) {
		const url = URL.createObjectURL(blob);
		const link = document.createElement('a');
		link.href = url;
		link.download = filename;
		link.click();
		setTimeout(() => URL.revokeObjectURL(url), URL_REVOKE_DELAY);
	}

	// --- API ---

	class HttpError extends Error {
		constructor(response) {
			super(`HTTP ${response.status} ${response.statusText}`.trim());
			this.status = response.status;
			this.retryAfterMs = (Number(response.headers.get('Retry-After')) || 0) * 1000;
		}
	}

	const isRetryable = error => !(error instanceof HttpError) || error.status === 429 || error.status >= 500;

	async function apiFetch(url, signal) {
		for (let attempt = 1; ; attempt++) {
			try {
				const response = await fetch(url, { signal, credentials: 'same-origin', headers: REQUEST_HEADERS });
				if (!response.ok) {
					throw new HttpError(response);
				}
				return response;
			} catch (error) {
				if (signal.aborted || attempt >= MAX_ATTEMPTS || !isRetryable(error)) {
					throw error;
				}
				const baseMs = error.status === 429 ? RATE_LIMIT_BASE_MS : RETRY_BASE_MS;
				const waitMs = error.retryAfterMs || baseMs * 2 ** (attempt - 1);
				log(`${error.message}, attempt ${attempt + 1}/${MAX_ATTEMPTS} in ${waitMs / 1000}s`, 'warn');
				await sleep(waitMs, signal);
			}
		}
	}

	// Pages backwards through time: each page starts at the start_time of the previous page's oldest trip
	async function fetchAllTrips(signal) {
		const tripsById = new Map();
		let offset = Date.now();
		for (let page = 1; ; page++) {
			const response = await apiFetch(`${HEADERS_ENDPOINT}?max=${PAGE_SIZE}&offset=${offset}`, signal);
			const batch = await response.json();
			if (!Array.isArray(batch) || !batch.length) {
				break;
			}
			batch.forEach(trip => tripsById.set(trip.id, trip));
			log(`Page ${page}: ${tripsById.size} trips found`);
			setProgress(0, tripsById.size, `Scanning, ${tripsById.size} trips so far`);

			const nextOffset = Number(batch.at(-1).start_time);
			if (!nextOffset || nextOffset >= offset) {
				break;
			}
			offset = nextOffset;
			await sleep(settings.delayMs, signal);
		}
		return [...tripsById.values()];
	}

	async function downloadTrip(trip, format, signal) {
		const url = FORMATS[format].buildUrl(trip.id, getTimezoneOffset(trip.start_time));
		const response = await apiFetch(url, signal);
		return response.text();
	}

	function getTripFilename(trip, format) {
		const title = trip.title || trip.ride_headers?.[0]?.title;
		return `${formatDate(trip.start_time)}_${sanitizeFilename(title)}_${trip.id}.${format}`;
	}

	// --- Export ---

	function setPaused(isPaused) {
		if (isPaused && !run.pauseGate) {
			run.pauseGate = new Promise(resolve => {
				run.releasePause = resolve;
			});
		} else if (!isPaused && run.pauseGate) {
			run.releasePause();
			run.pauseGate = null;
		}
		renderControls();
	}

	async function exportAll() {
		const { format, packZip } = settings;
		const { signal } = run.controller;
		const zip = packZip ? new JSZip() : null;
		let saved = 0;
		let failed = 0;
		let total = 0;

		try {
			setProgress(0, 0, 'Fetching trip list');
			const trips = await fetchAllTrips(signal);
			total = trips.length;
			log(`Found ${total} trips`, 'success');
			if (!total) {
				return;
			}

			for (const [index, trip] of trips.entries()) {
				await run.pauseGate;
				signal.throwIfAborted();
				const filename = getTripFilename(trip, format);
				setProgress(index + 1, total, filename);
				try {
					const content = await downloadTrip(trip, format, signal);
					if (zip) {
						zip.file(filename, content);
					} else {
						saveBlob(new Blob([content], { type: FORMATS[format].mime }), filename);
					}
					saved++;
					log(`[${index + 1}/${total}] ${filename}`);
				} catch (error) {
					if (signal.aborted) {
						throw error;
					}
					failed++;
					log(`Trip ${trip.id} failed: ${error.message}`, 'error');
					console.error(LOG_PREFIX, trip, error);
				}
				await sleep(settings.delayMs, signal);
			}
		} catch (error) {
			if (!signal.aborted) {
				log(`Export stopped: ${error.message}`, 'error');
				console.error(LOG_PREFIX, error);
			}
		}

		if (signal.aborted) {
			log('Export cancelled', 'warn');
		}
		if (zip && saved) {
			await saveZip(zip, format, signal.aborted);
		}
		log(`Done: ${saved} exported, ${failed} failed`, failed ? 'warn' : 'success');
		setProgress(saved, total, signal.aborted ? 'Cancelled' : 'Complete');
	}

	async function saveZip(zip, format, isPartial) {
		setProgress(1, 1, 'Compressing ZIP');
		try {
			const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } });
			const suffix = isPartial ? '_partial' : '';
			const filename = `Bosch_eBike_Activities_${formatDate(Date.now())}_${format.toUpperCase()}${suffix}.zip`;
			saveBlob(blob, filename);
			log(`Saved ${filename}`, 'success');
		} catch (error) {
			log(`ZIP failed: ${error.message}`, 'error');
			console.error(LOG_PREFIX, error);
		}
	}

	// --- UI ---

	const STYLES = `
		.bect-toggle, .bect-widget {
			position: fixed; right: 24px; bottom: 24px; z-index: 99999;
			font: 13px/1.4 system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; color: #0f191e;
		}
		.bect-toggle {
			padding: 10px 16px; border: none; border-radius: 999px; background: #007bc0; color: #fff;
			font-weight: 600; box-shadow: 0 4px 16px rgb(0 0 0 / 20%); cursor: pointer;
		}
		.bect-widget {
			display: flex; flex-direction: column; width: 380px; overflow: hidden;
			background: #fff; border: 1px solid #d1d5db; border-radius: 12px; box-shadow: 0 8px 32px rgb(0 0 0 / 20%);
		}
		.bect-toggle[hidden], .bect-widget[hidden], .bect-widget [hidden] { display: none; }
		.bect-header {
			display: flex; justify-content: space-between; align-items: center; padding: 12px 16px;
			background: linear-gradient(135deg, #007bc0, #005a8c); color: #fff; font-weight: 600;
		}
		.bect-close { border: none; background: none; color: inherit; font-size: 16px; cursor: pointer; }
		.bect-body { display: flex; flex-direction: column; gap: 12px; max-height: 480px; padding: 16px; overflow-y: auto; }
		.bect-row { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
		.bect-field { padding: 6px 10px; border: 1px solid #d1d5db; border-radius: 6px; background: #f9fafb; font: inherit; }
		.bect-actions { display: flex; gap: 8px; }
		.bect-button { padding: 8px 16px; border: none; border-radius: 6px; font: inherit; font-weight: 600; cursor: pointer; }
		.bect-button:disabled { background: #9ca3af; cursor: not-allowed; }
		.bect-primary { flex: 1; background: #007bc0; color: #fff; }
		.bect-primary:hover:enabled { background: #005a8c; }
		.bect-secondary { background: #e5e7eb; color: #374151; }
		.bect-danger { background: #ef4444; color: #fff; }
		.bect-detail { overflow: hidden; color: #6b7280; font-size: 11px; text-overflow: ellipsis; white-space: nowrap; }
		.bect-progress { height: 8px; overflow: hidden; border-radius: 999px; background: #e5e7eb; }
		.bect-bar { width: 0; height: 100%; background: #007bc0; transition: width .2s ease; }
		.bect-log {
			display: flex; flex-direction: column; gap: 4px; height: 110px; padding: 8px; overflow-y: auto;
			border-radius: 6px; background: #1e293b; color: #94a3b8; font: 11px/1.4 ui-monospace, monospace;
		}
		.bect-log > div { word-break: break-word; }
		.bect-log .bect-success { color: #4ade80; }
		.bect-log .bect-warn { color: #facc15; }
		.bect-log .bect-error { color: #f87171; }
	`;

	function buildWidget() {
		const toggle = document.createElement('button');
		toggle.type = 'button';
		toggle.className = 'bect-toggle';
		toggle.textContent = '⚡ Activity Export';
		toggle.addEventListener('click', () => toggleWidget(true));

		const formatOptions = Object.entries(FORMATS)
			.map(([key, { label }]) => `<option value="${key}">${label}</option>`)
			.join('');

		const widget = document.createElement('section');
		widget.className = 'bect-widget';
		widget.hidden = true;
		widget.innerHTML = `
			<div class="bect-header">
				<span>⚡ Bosch Activity Export</span>
				<button type="button" class="bect-close" data-action="close" title="Close">✕</button>
			</div>
			<div class="bect-body">
				<label class="bect-row"><strong>Format</strong><select class="bect-field" name="format">${formatOptions}</select></label>
				<label class="bect-row"><strong>Pack as one ZIP</strong><input type="checkbox" name="packZip"></label>
				<label class="bect-row">Delay between requests (ms)
					<input type="number" class="bect-field" name="delayMs" min="${MIN_DELAY_MS}" max="${MAX_DELAY_MS}" step="50" style="width:80px">
				</label>
				<div class="bect-actions">
					<button type="button" class="bect-button bect-primary" data-action="start">Scan &amp; export all</button>
					<button type="button" class="bect-button bect-secondary" data-action="pause" hidden>Pause</button>
					<button type="button" class="bect-button bect-danger" data-action="cancel" hidden>Cancel</button>
				</div>
				<div>
					<div class="bect-row"><strong data-ref="label">Ready</strong><span class="bect-detail" data-ref="detail"></span></div>
					<div class="bect-progress"><div class="bect-bar" data-ref="bar"></div></div>
				</div>
				<div class="bect-log" data-ref="log"></div>
			</div>
		`;

		widget.querySelectorAll('[data-ref]').forEach(element => {
			ui[element.dataset.ref] = element;
		});
		widget.querySelectorAll('[data-action]').forEach(element => {
			ui[element.dataset.action] = element;
		});
		ui.inputs = {
			format: widget.querySelector('[name=format]'),
			packZip: widget.querySelector('[name=packZip]'),
			delayMs: widget.querySelector('[name=delayMs]')
		};
		ui.inputs.format.value = settings.format;
		ui.inputs.packZip.checked = settings.packZip;
		ui.inputs.delayMs.value = settings.delayMs;

		widget.addEventListener('click', handleWidgetClick);
		widget.addEventListener('change', handleSettingsChange);
		ui.toggle = toggle;
		ui.widget = widget;
		document.body.append(toggle, widget);
		log('Ready. Exports every trip of the signed-in account.');
	}

	function ensureWidget() {
		if (!ui.widget?.isConnected) {
			buildWidget();
		}
	}

	function toggleWidget(isOpen) {
		ensureWidget();
		ui.widget.hidden = !isOpen;
		ui.toggle.hidden = isOpen;
	}

	function renderControls() {
		ui.start.disabled = run.isRunning;
		ui.pause.hidden = !run.isRunning;
		ui.cancel.hidden = !run.isRunning;
		ui.pause.textContent = run.pauseGate ? 'Resume' : 'Pause';
		Object.values(ui.inputs).forEach(field => {
			field.disabled = run.isRunning;
		});
	}

	function setProgress(current, total, detail) {
		const percent = total > 0 ? Math.round((current / total) * 100) : 0;
		ui.bar.style.width = `${percent}%`;
		ui.label.textContent = total > 0 ? `${current} / ${total} (${percent}%)` : 'Working';
		ui.detail.textContent = detail;
		ui.detail.title = detail;
	}

	function log(message, level = 'info') {
		const logMethod = level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'log';
		console[logMethod](LOG_PREFIX, message);
		if (!ui.log) {
			return;
		}
		const entry = document.createElement('div');
		entry.className = `bect-${level}`;
		entry.textContent = `[${new Date().toLocaleTimeString()}] ${message}`;
		ui.log.append(entry);
		while (ui.log.childElementCount > LOG_LIMIT) {
			ui.log.firstElementChild.remove();
		}
		ui.log.scrollTop = ui.log.scrollHeight;
	}

	// --- Event handlers ---

	async function handleStart() {
		run.isRunning = true;
		run.controller = new AbortController();
		renderControls();
		try {
			await exportAll();
		} finally {
			run.isRunning = false;
			run.controller = null;
			setPaused(false);
		}
	}

	function handleCancel() {
		run.controller?.abort(new DOMException('Cancelled by user', 'AbortError'));
		setPaused(false);
	}

	function handleWidgetClick(event) {
		const action = event.target.closest('[data-action]')?.dataset.action;
		if (action === 'close') {
			toggleWidget(false);
		} else if (action === 'start' && !run.isRunning) {
			handleStart();
		} else if (action === 'pause' && run.isRunning) {
			setPaused(!run.pauseGate);
			log(run.pauseGate ? 'Paused' : 'Resumed', 'warn');
		} else if (action === 'cancel') {
			handleCancel();
		}
	}

	function handleSettingsChange() {
		const { format, packZip, delayMs } = ui.inputs;
		settings.format = format.value;
		settings.packZip = packZip.checked;
		settings.delayMs = clampDelay(delayMs.value);
		delayMs.value = settings.delayMs;
		GM_setValue(STORE_SETTINGS, settings);
	}

	function handleBeforeUnload(event) {
		if (run.isRunning) {
			event.preventDefault();
		}
	}

	// --- Init ---

	GM_addStyle(STYLES);
	buildWidget();
	GM_registerMenuCommand('Open activity export', () => toggleWidget(true));
	window.addEventListener('beforeunload', handleBeforeUnload);
})();
