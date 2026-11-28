// ==UserScript==
// @name         1110101 · Google Photos Toolkit
// @namespace    1110101
// @version      1.0.2
// @description  Triage mode for Google Photos: go through photos one by one and keep or trash each with large buttons or the keyboard. Resumes where you left off
// @author       1110101@oczc.de
// @match        https://photos.google.com/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=photos.google.com
// @grant        GM_addStyle
// @grant        GM_getValue
// @grant        GM_setValue
// @run-at       document-idle
// @noframes
// @license      MIT
// @downloadURL  https://raw.githubusercontent.com/1110101/tampermonkey_personal_scripts/main/Google%20Photos%20Toolkit.user.js
// @updateURL    https://raw.githubusercontent.com/1110101/tampermonkey_personal_scripts/main/Google%20Photos%20Toolkit.user.js
// ==/UserScript==

/*
 * CHANGELOG
 *
 * v1.0.0
 * - Triage bar on top of the native photo viewer: back, trash, keep
 * - Keyboard control, automatic confirmation of the trash dialog, undo via the native toast
 * - Resume at the last undecided photo, start from any open photo or the first visible one
 */

(function () {
	'use strict';

	// ───────────────────────── Constants ─────────────────────────

	const LOG_PREFIX = '[GP Toolkit]';
	const PHOTO_PATH = /\/photo\/[^/]+\/?$/;
	const STORE_RESUME = 'resume';
	const STORE_STATS = 'stats';
	const STORE_DIRECTION = 'direction';
	const SESSION_ACTIVE = 'gpt-active';
	const NAV_TIMEOUT = 1500;
	const DIALOG_TIMEOUT = 4000;
	const TRASH_TIMEOUT = 8000;
	const UNDO_WINDOW = 10000;
	const PRESS_DURATION = 180;
	// A removal pressed this soon after the photo changed was aimed at the previous photo
	const REMOVE_GRACE = 400;

	const SELECTORS = {
		// Language independent: the viewer's delete control lives in a [data-delete-origin] wrapper
		trash: '[data-delete-origin] button',
		dialog: '[role="dialog"], [role="alertdialog"]',
		toastButton: '[aria-live] button, [role="status"] button, [role="alert"] button',
		gridPhoto: 'a[href*="/photo/"]',
		// Overflow menu of the viewer; its entries carry no ids except the numeric jslog prefix
		menuButton: 'button[aria-haspopup="menu"]',
		archiveItem: '[role="menu"] li[jslog^="33400;"]',
		lockItem: '[role="menu"] li[jslog^="4541292;"]',
		// Google's info side panel: one <dl> per loaded photo, all but the current one sit in a hidden c-wiz
		infoPanel: '[jsname="PvRhvb"]',
		infoToggle: '[jsname="Kt8BFb"] button',
		infoDate: '[jsname="pG3jE"]',
		infoTime: '[jsname="VsDGqb"] span',
		infoPlace: '[jsname="rdDVee"] > div'
	};

	const KEYS = {
		keep: ['k', 'enter'],
		back: ['b'],
		direction: ['r'],
		trash: ['d', 'x', 'delete', 'backspace', 'arrowdown'],
		archive: ['a'],
		lock: ['l'],
		undo: ['z', 'u'],
		hide: ['h'],
		fullscreen: ['f'],
		exit: ['escape']
	};

	const state = {
		active: false,
		// 'next' walks with ArrowRight, 'prev' with ArrowLeft
		direction: GM_getValue(STORE_DIRECTION, 'next') === 'prev' ? 'prev' : 'next',
		lastTrashDirection: 'next',
		busy: false,
		photoChangedAt: 0,
		hidden: false,
		pendingStart: false,
		openedInfo: false,
		menuOpen: false,
		lastTrashAt: 0,
		lastRemovalStat: 'trashed',
		session: { kept: 0, trashed: 0, archived: 0, locked: 0 }
	};

	// ───────────────────────── Helpers ─────────────────────────

	const isPhotoPath = () => PHOTO_PATH.test(location.pathname);

	const isVisible = (element) => {
		const rect = element.getBoundingClientRect();
		return rect.width > 0 && rect.height > 0 && getComputedStyle(element).visibility !== 'hidden';
	};

	const el = (tag, props = {}, children = []) => {
		const node = document.createElement(tag);
		for (const [key, value] of Object.entries(props)) {
			if (key === 'class') {
				node.className = value;
			} else if (key === 'text') {
				node.textContent = value;
			} else if (key.startsWith('on')) {
				node.addEventListener(key.slice(2).toLowerCase(), value);
			} else {
				node.setAttribute(key, value);
			}
		}
		node.append(...children);
		return node;
	};

	/** Resolves with the first truthy predicate result, or null after the timeout. */
	const waitFor = (predicate, timeout) => new Promise((resolve) => {
		const initial = predicate();
		if (initial) {
			resolve(initial);
			return;
		}
		const check = () => {
			const value = predicate();
			if (value) {
				finish(value);
			}
		};
		const finish = (value) => {
			observer.disconnect();
			clearTimeout(timer);
			window.navigation?.removeEventListener('currententrychange', check);
			resolve(value);
		};
		const observer = new MutationObserver(check);
		const timer = setTimeout(() => finish(null), timeout);
		window.navigation?.addEventListener('currententrychange', check);
		observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
	});

	/** Google Photos reacts to synthetic keydown events, which keeps navigation language independent. */
	const sendKey = (key, keyCode, extra = {}) => {
		document.body.dispatchEvent(new KeyboardEvent('keydown', {
			key, keyCode, which: keyCode, code: key, bubbles: true, cancelable: true, ...extra
		}));
	};

	const findDialogs = () => [...document.querySelectorAll(SELECTORS.dialog)]
		.filter((dialog) => !ui.root.contains(dialog) && isVisible(dialog));

	// ───────────────────────── Storage ─────────────────────────

	const loadStats = () => ({ kept: 0, trashed: 0, archived: 0, locked: 0, ...GM_getValue(STORE_STATS, {}) });

	const bumpStat = (name, delta) => {
		state.session[name] = Math.max(0, state.session[name] + delta);
		const stats = loadStats();
		stats[name] = Math.max(0, stats[name] + delta);
		GM_setValue(STORE_STATS, stats);
	};

	const loadResume = () => GM_getValue(STORE_RESUME, null);

	/** The saved photo is always the current, still undecided one, so it is never a trashed photo. */
	const saveResume = () => {
		if (isPhotoPath()) {
			GM_setValue(STORE_RESUME, { path: location.pathname, savedAt: Date.now() });
		}
	};

	// ───────────────────────── UI ─────────────────────────

	// Material 3 tokens as used by Google Photos. The viewer is always dark, the library follows the system theme.
	GM_addStyle(`
		#gpt-root { position: fixed; inset: 0; z-index: 2147483000; pointer-events: none;
			font: 500 14px/20px 'Google Sans', 'Google Sans Text', Roboto, Arial, sans-serif; letter-spacing: .1px;
			--gpt-surface: #fff; --gpt-on-surface: #1f1f1f; --gpt-muted: #444746; --gpt-primary: #0b57d0;
			--gpt-tonal: #c2e7ff; --gpt-on-tonal: #001d35; --gpt-hover: rgba(31, 31, 31, .08);
			--gpt-shadow: 0 1px 3px rgba(60, 64, 67, .3), 0 4px 8px 3px rgba(60, 64, 67, .15);
			color: var(--gpt-on-surface); }
		#gpt-root.gpt-dark { --gpt-surface: #282a2c; --gpt-on-surface: #e3e3e3; --gpt-muted: #c4c7c5;
			--gpt-primary: #a8c7fa; --gpt-tonal: #004a77; --gpt-on-tonal: #c2e7ff; --gpt-hover: rgba(227, 227, 227, .08);
			--gpt-shadow: 0 1px 3px rgba(0, 0, 0, .3), 0 4px 8px 3px rgba(0, 0, 0, .15); }
		@media (prefers-color-scheme: dark) {
			#gpt-root { --gpt-surface: #282a2c; --gpt-on-surface: #e3e3e3; --gpt-muted: #c4c7c5;
				--gpt-primary: #a8c7fa; --gpt-tonal: #004a77; --gpt-on-tonal: #c2e7ff; --gpt-hover: rgba(227, 227, 227, .08);
				--gpt-shadow: 0 1px 3px rgba(0, 0, 0, .3), 0 4px 8px 3px rgba(0, 0, 0, .15); }
		}
		#gpt-root button { font: inherit; letter-spacing: inherit; color: inherit; border: 0; margin: 0; cursor: pointer;
			pointer-events: auto; background: none; position: relative; overflow: hidden; }
		#gpt-root button::after { content: ''; position: absolute; inset: 0; background: currentColor; opacity: 0;
			transition: opacity .15s; }
		#gpt-root button:hover::after { opacity: .08; }
		#gpt-root button:active::after, #gpt-root button.gpt-pressed::after, #gpt-root button.gpt-working::after { opacity: .2; }
		#gpt-root button { transition: transform .08s; }
		#gpt-root button:active, #gpt-root button.gpt-pressed, #gpt-root button.gpt-working { transform: scale(.96); }
		#gpt-root button:disabled { opacity: .38; cursor: default; }
		#gpt-root button:disabled::after { display: none; }
		#gpt-root [hidden] { display: none !important; }
		#gpt-root svg { width: 24px; height: 24px; fill: currentColor; flex: none; }

		/* Google only loads date and place while its info panel is open, so keep it open but out of sight */
		html.gpt-triage [jsname="PvRhvb"] { display: none !important; }
		html.gpt-triage [jsname="r4rOcc"] { right: 0 !important; }

		#gpt-dock { position: absolute; left: 50%; bottom: 24px; transform: translateX(-50%); display: flex;
			flex-direction: column; align-items: center; gap: 12px; }
		#gpt-info { display: flex; align-items: center; gap: 16px; height: 36px; padding: 0 16px; border-radius: 18px;
			pointer-events: auto; background: var(--gpt-surface); box-shadow: var(--gpt-shadow); white-space: nowrap; }
		#gpt-info span { display: flex; align-items: center; gap: 4px; }
		#gpt-root #gpt-info svg { width: 18px; height: 18px; color: var(--gpt-muted); }
		#gpt-bar { display: flex;
			align-items: center; gap: 12px; padding: 12px; border-radius: 28px; pointer-events: auto;
			background: var(--gpt-surface); box-shadow: var(--gpt-shadow); }
		.gpt-big { min-width: 208px; height: 72px; padding: 0 28px; border-radius: 36px; display: flex;
			align-items: center; justify-content: center; gap: 12px; }
		.gpt-big .gpt-label { font-size: 16px; line-height: 24px; text-align: left; }
		.gpt-big .gpt-hint { display: block; font: 400 12px/16px Roboto, Arial, sans-serif; letter-spacing: .3px; opacity: .8; }
		#gpt-root .gpt-back { min-width: 0; color: var(--gpt-primary); box-shadow: inset 0 0 0 1px #8e918f; }
		#gpt-root .gpt-trash { background: #f2b8b5; color: #601410; }
		#gpt-root .gpt-keep { background: #a8c7fa; color: #062e6f; }
		#gpt-side { display: grid; grid-template-columns: repeat(2, minmax(148px, auto)); order: 4; }
		.gpt-back { order: 1; } .gpt-trash { order: 2; } .gpt-keep { order: 3; }
		.gpt-reverse .gpt-back { order: 3; } .gpt-reverse .gpt-keep { order: 1; }
		.gpt-small { white-space: nowrap; height: 24px; padding: 0 12px; border-radius: 14px; display: flex; align-items: center;
			justify-content: space-between; gap: 12px; color: var(--gpt-primary) !important; }
		.gpt-small .gpt-hint { font: 400 12px/16px Roboto, Arial, sans-serif; color: var(--gpt-muted); }
		#gpt-count { font: 400 12px/16px Roboto, Arial, sans-serif; letter-spacing: .3px; color: var(--gpt-muted);
			padding: 4px 12px 0; white-space: nowrap; grid-column: 1 / -1; }

		#gpt-root #gpt-pill { position: absolute; left: 24px; bottom: 24px; height: 56px; padding: 0 20px 0 16px;
			border-radius: 16px; display: flex; align-items: center; gap: 12px; background: var(--gpt-tonal);
			color: var(--gpt-on-tonal); box-shadow: var(--gpt-shadow); }
		#gpt-menu { position: absolute; left: 24px; bottom: 92px; width: 328px; padding: 8px 0; border-radius: 16px;
			display: flex; flex-direction: column; pointer-events: auto; background: var(--gpt-surface);
			box-shadow: var(--gpt-shadow); }
		#gpt-menu button { min-height: 64px; padding: 10px 24px; text-align: left; font-size: 16px; font-weight: 400;
			line-height: 24px; }
		#gpt-menu button small { display: block; font: 400 14px/20px Roboto, Arial, sans-serif; letter-spacing: .2px;
			color: var(--gpt-muted); }
		#gpt-menu p { font: 400 12px/16px Roboto, Arial, sans-serif; letter-spacing: .3px; color: var(--gpt-muted);
			margin: 0; padding: 8px 24px 4px; }
		#gpt-menu p:first-of-type { border-top: 1px solid var(--gpt-hover); margin-top: 8px; padding-top: 12px; }

		#gpt-toast { padding: 14px 16px;
			border-radius: 4px; background: #e3e3e3; color: #303030; font: 400 14px/20px Roboto, Arial, sans-serif;
			letter-spacing: .25px; box-shadow: 0 1px 3px rgba(0, 0, 0, .3), 0 4px 8px 3px rgba(0, 0, 0, .15);
			opacity: 0; transition: opacity .15s; }
		#gpt-toast.gpt-show { opacity: 1; }
	`);

	// Material Symbols paths (24 px grid)
	const ICONS = {
		forward: 'M12 4l-1.41 1.41L16.17 11H4v2h12.17l-5.58 5.59L12 20l8-8z',
		back: 'M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z',
		trash: 'M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z',
		keep: 'M9 16.17L4.83 12l-1.41 1.41L9 19 21 7l-1.41-1.41z',
		place: 'M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5a2.5 2.5 0 010-5 2.5 2.5 0 010 5z',
		sweep: 'M15 16h4v2h-4zm0-8h7v2h-7zm0 4h6v2h-6zM3 18c0 1.1.9 2 2 2h6c1.1 0 2-.9 2-2V8H3v10zM14 5h-3l-1-1H6L5 5H2v2h12z'
	};

	const icon = (name) => {
		const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
		svg.setAttribute('viewBox', '0 0 24 24');
		svg.setAttribute('aria-hidden', 'true');
		path.setAttribute('d', ICONS[name]);
		svg.append(path);
		return svg;
	};

	const bigButton = (name, label, hint, handler) => el('button', {
		class: `gpt-big gpt-${name}`, type: 'button', tabindex: '-1', onClick: handler
	}, [icon(name), el('span', { class: 'gpt-label' }, [label, el('span', { class: 'gpt-hint', text: hint })])]);

	const smallButton = (label, hint, handler) => el('button', {
		class: 'gpt-small', type: 'button', tabindex: '-1', onClick: handler
	}, [el('span', { text: label }), el('span', { class: 'gpt-hint', text: hint })]);

	const ui = {
		root: el('div', { id: 'gpt-root' }),
		toast: el('div', { id: 'gpt-toast', role: 'status' }),
		count: el('div', { id: 'gpt-count' }),
		infoDate: el('span'),
		infoPlace: el('span'),
		pillLabel: el('span'),
		pill: el('button', { id: 'gpt-pill', type: 'button', tabindex: '-1' }),
		menu: el('div', { id: 'gpt-menu', hidden: '' })
	};

	const buildUi = () => {
		// Keyed by action name so the keyboard can show the same pressed state as a click
		ui.buttons = {
			back: bigButton('back', 'Zurück', '←  B', () => goBack()),
			trash: bigButton('trash', 'Papierkorb', 'D  ↓  Entf', () => trashCurrent()),
			keep: bigButton('keep', 'Behalten', '→  K  Enter', () => keepCurrent()),
			undo: smallButton('Rückgängig', 'Z', () => undoTrash()),
			archive: smallButton('Archivieren', 'A', () => archiveCurrent()),
			lock: smallButton('Gesperrter Ordner', 'L', () => lockCurrent()),
			direction: smallButton('', 'R', () => toggleDirection()),
			hide: smallButton('Ausblenden', 'H', () => toggleHidden()),
			exit: smallButton('Beenden', 'Esc', () => stop())
		};
		ui.undo = ui.buttons.undo;
		ui.bar = el('div', { id: 'gpt-bar', hidden: '' }, [
			ui.buttons.back,
			ui.buttons.trash,
			ui.buttons.keep,
			el('div', { id: 'gpt-side' }, [
				ui.buttons.archive, ui.buttons.lock, ui.buttons.undo, ui.buttons.direction,
				ui.buttons.hide, ui.buttons.exit, ui.count
			])
		]);
		ui.pill.append(icon('sweep'), ui.pillLabel);
		ui.pill.addEventListener('click', handlePillClick);
		ui.infoPlaceWrap = el('span', {}, [icon('place'), ui.infoPlace]);
		ui.info = el('div', { id: 'gpt-info', hidden: '' }, [ui.infoDate, ui.infoPlaceWrap]);
		ui.root.append(ui.menu, ui.pill, el('div', { id: 'gpt-dock' }, [ui.toast, ui.info, ui.bar]));
		document.body.append(ui.root);
	};

	/** Shows the pressed state for a key press; a held key keeps refreshing it. */
	const pressTimers = new Map();
	const showPressed = (action) => {
		const button = ui.buttons[action];
		if (!button || button.disabled) {
			return;
		}
		button.classList.add('gpt-pressed');
		clearTimeout(pressTimers.get(action));
		pressTimers.set(action, setTimeout(() => button.classList.remove('gpt-pressed'), PRESS_DURATION));
	};

	let toastTimer = 0;
	const showToast = (message, duration = 2500) => {
		ui.toast.textContent = message;
		ui.toast.classList.add('gpt-show');
		clearTimeout(toastTimer);
		toastTimer = setTimeout(() => ui.toast.classList.remove('gpt-show'), duration);
	};

	const formatDate = (timestamp) => new Date(timestamp).toLocaleString('de-DE', {
		day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit'
	});

	const menuButton = (label, detail, handler) => el('button', { type: 'button', tabindex: '-1', onClick: handler }, [
		el('span', { text: label }), el('small', { text: detail })
	]);

	const renderMenu = () => {
		const resume = loadResume();
		const stats = loadStats();
		const items = [];
		if (resume?.path) {
			items.push(menuButton('Fortsetzen', `Letzter Stand: ${formatDate(resume.savedAt)}`, resumeTriage));
		}
		items.push(
			menuButton('Beim ersten sichtbaren Foto starten', 'Vorher an die gewünschte Stelle scrollen', startAtFirstVisible),
			el('p', { text: 'Oder ein Foto öffnen und T drücken, dann geht es genau dort los.' }),
			el('p', {
				text: `Bisher insgesamt: ${stats.kept} behalten, ${stats.trashed} im Papierkorb, ${stats.archived} archiviert`
			})
		);
		ui.menu.replaceChildren(...items);
	};

	// ───────────────────────── Photo info (date and place) ─────────────────────────

	const readPhotoInfo = () => {
		const list = [...document.querySelectorAll(`${SELECTORS.infoPanel} dl`)]
			.find((candidate) => !candidate.closest('c-wiz[style*="none"]'));
		if (!list) {
			return null;
		}
		const text = (selector) => list.querySelector(selector)?.textContent.trim() ?? '';
		return {
			date: [text(SELECTORS.infoDate), text(SELECTORS.infoTime)].filter(Boolean).join(' · '),
			place: text(SELECTORS.infoPlace)
		};
	};

	const renderInfo = () => {
		const info = state.active ? readPhotoInfo() : null;
		ui.infoDate.textContent = info?.date ?? '';
		ui.infoPlace.textContent = info?.place ?? '';
		ui.infoPlaceWrap.hidden = !info?.place;
		ui.info.hidden = !state.active || state.hidden || !info?.date;
	};

	let infoFrame = 0;
	const infoObserver = new MutationObserver(() => {
		cancelAnimationFrame(infoFrame);
		infoFrame = requestAnimationFrame(renderInfo);
	});

	const findInfoToggle = () => [...document.querySelectorAll(SELECTORS.infoToggle)].find(isVisible);

	const isInfoOpen = () => {
		const panel = document.querySelector(SELECTORS.infoPanel);
		return Boolean(panel?.querySelector('c-wiz')) && panel.style.display !== 'none';
	};

	const enableInfo = async () => {
		// Hide first, so the photo never shrinks to make room for the panel
		document.documentElement.classList.add('gpt-triage');
		const toggle = await waitFor(findInfoToggle, DIALOG_TIMEOUT);
		if (!state.active) {
			return;
		}
		if (toggle && !isInfoOpen()) {
			toggle.click();
			state.openedInfo = true;
		}
		const panel = await waitFor(() => document.querySelector(SELECTORS.infoPanel), NAV_TIMEOUT);
		if (!panel || !state.active) {
			console.warn(LOG_PREFIX, 'Info panel not found, date and place stay hidden');
			return;
		}
		infoObserver.observe(panel, { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] });
		renderInfo();
	};

	const disableInfo = () => {
		infoObserver.disconnect();
		// Leave the panel the way it was found; if the viewer is already gone, retry on the next stop
		const toggle = state.openedInfo ? findInfoToggle() : null;
		if (toggle) {
			toggle.click();
			state.openedInfo = false;
		}
		document.documentElement.classList.remove('gpt-triage');
	};

	const render = () => {
		const onPhoto = isPhotoPath();
		ui.root.classList.toggle('gpt-dark', onPhoto);
		ui.bar.hidden = !state.active || state.hidden;
		ui.pill.hidden = state.active && !state.hidden;
		ui.pillLabel.textContent = state.active ? 'Leiste einblenden (H)' : onPhoto ? 'Aussortieren ab hier (T)' : 'Aussortieren';
		if (state.active || onPhoto) {
			state.menuOpen = false;
		}
		ui.menu.hidden = !state.menuOpen;
		const forward = state.direction === 'next';
		ui.root.classList.toggle('gpt-reverse', !forward);
		ui.buttons.keep.querySelector('.gpt-hint').textContent = forward ? '→  K  Enter' : '←  K  Enter';
		ui.buttons.back.querySelector('.gpt-hint').textContent = forward ? '←  B' : '→  B';
		ui.buttons.back.querySelector('path').setAttribute('d', forward ? ICONS.back : ICONS.forward);
		ui.buttons.direction.firstChild.textContent = forward ? 'Richtung: vorwärts' : 'Richtung: rückwärts';
		ui.undo.disabled = Date.now() - state.lastTrashAt > UNDO_WINDOW;
		const { kept, trashed, archived, locked } = state.session;
		ui.count.textContent = [
			`${kept} behalten`, `${trashed} gelöscht`,
			archived ? `${archived} archiviert` : '', locked ? `${locked} gesperrt` : ''
		].filter(Boolean).join(' · ');
		renderInfo();
	};

	// ───────────────────────── Triage actions ─────────────────────────

	/**
	 * One action at a time. Input that arrives while an action is still running is dropped instead of
	 * queued: it was pressed while looking at the old photo and must never hit the next, unseen one.
	 * The button of the running action stays pressed so it is visible that the input was taken.
	 */
	const runExclusive = async (name, action) => {
		if (!state.active || state.busy) {
			return;
		}
		state.busy = true;
		ui.buttons[name]?.classList.add('gpt-working');
		try {
			await action();
		} catch (error) {
			console.error(LOG_PREFIX, error);
			showToast('Aktion fehlgeschlagen, siehe Konsole', 5000);
		} finally {
			state.busy = false;
			ui.buttons[name]?.classList.remove('gpt-working');
			render();
		}
	};

	/**
	 * Hides the confirmation dialog while it is confirmed automatically. Called from a MutationObserver,
	 * so it runs before the dialog is painted. Returns a function that makes it visible again.
	 */
	const concealDialog = (dialog, trashButton) => {
		let layer = dialog;
		while (layer.parentElement && layer.parentElement !== document.body) {
			layer = layer.parentElement;
		}
		// Only hide the whole layer (dialog plus backdrop) if it is not the app itself
		const target = trashButton && layer.contains(trashButton) ? dialog : layer;
		target.style.opacity = '0';
		return () => {
			target.style.opacity = '';
		};
	};

	const navigate = async (direction) => {
		const before = location.pathname;
		if (direction === 'next') {
			sendKey('ArrowRight', 39);
		} else {
			sendKey('ArrowLeft', 37);
		}
		return Boolean(await waitFor(() => location.pathname !== before, NAV_TIMEOUT));
	};

	const opposite = (direction) => (direction === 'next' ? 'prev' : 'next');

	const keepCurrent = () => runExclusive('keep', async () => {
		if (await navigate(state.direction)) {
			bumpStat('kept', 1);
		} else {
			showToast('Kein weiteres Foto in dieser Richtung');
		}
	});

	const goBack = () => runExclusive('back', async () => {
		if (!await navigate(opposite(state.direction))) {
			showToast('Kein Foto davor');
		}
	});

	const toggleDirection = () => {
		state.direction = opposite(state.direction);
		GM_setValue(STORE_DIRECTION, state.direction);
		render();
	};

	const clickTrash = () => {
		const button = [...document.querySelectorAll(SELECTORS.trash)].findLast(isVisible);
		if (button) {
			button.click();
		} else {
			sendKey('#', 51, { shiftKey: true, code: 'Digit3' });
		}
		return true;
	};

	/** Opens the viewer's overflow menu and clicks one entry. Returns false if the photo does not offer it. */
	const clickMenuItem = async (selector) => {
		const menuButton = [...document.querySelectorAll(SELECTORS.menuButton)].findLast(isVisible);
		if (!menuButton) {
			return false;
		}
		menuButton.click();
		const item = await waitFor(() => [...document.querySelectorAll(selector)].find(isVisible), NAV_TIMEOUT);
		if (!item) {
			// Clicking the button again closes the menu
			menuButton.click();
			return false;
		}
		item.click();
		return true;
	};

	/** Everything that takes the current photo out of the library runs through the same confirm-and-verify flow. */
	const REMOVALS = {
		trash: { stat: 'trashed', label: 'Löschen', trigger: clickTrash },
		archive: { stat: 'archived', label: 'Archivieren', trigger: () => clickMenuItem(SELECTORS.archiveItem) },
		lock: { stat: 'locked', label: 'Verschieben in den gesperrten Ordner', trigger: () => clickMenuItem(SELECTORS.lockItem) }
	};

	const removeCurrent = (kind) => runExclusive(kind, async () => {
		const { stat, label, trigger } = REMOVALS[kind];
		const before = location.pathname;
		const knownDialogs = new Set(findDialogs());
		if (!await trigger()) {
			showToast(`${label} ist für dieses Foto nicht verfügbar`, 5000);
			return;
		}

		let revealDialog = () => {};
		const result = await waitFor(() => {
			if (location.pathname !== before) {
				return 'moved';
			}
			const dialog = findDialogs().find((candidate) => !knownDialogs.has(candidate) && candidate.querySelector('button'));
			if (dialog) {
				revealDialog = concealDialog(dialog, document.querySelector(SELECTORS.trash));
			}
			return dialog ?? null;
		}, DIALOG_TIMEOUT);

		if (!result) {
			console.warn(LOG_PREFIX, 'No dialog and no navigation after', kind);
			showToast(`${label} fehlgeschlagen: Google Fotos hat nicht reagiert`, 5000);
			return;
		}
		if (result !== 'moved') {
			// The confirming action is the last button of the dialog, cancel comes first
			const confirm = [...result.querySelectorAll('button')].filter(isVisible).at(-1);
			if (!confirm) {
				revealDialog();
				showToast(`${label} fehlgeschlagen: Bestätigungsdialog nicht erkannt`, 5000);
				return;
			}
			confirm.click();
			if (!await waitFor(() => location.pathname !== before, TRASH_TIMEOUT)) {
				revealDialog();
				console.warn(LOG_PREFIX, 'Photo did not change after confirming the dialog');
				showToast(`${label} fehlgeschlagen, das Foto ist noch da`, 5000);
				return;
			}
		}
		// Google may reuse the dialog element, so never leave it invisible for the next manual delete
		setTimeout(revealDialog, 1000);
		state.lastTrashAt = Date.now();
		state.lastTrashDirection = state.direction;
		state.lastRemovalStat = stat;
		bumpStat(stat, 1);
		// Google Photos always continues with the following photo, so step over it when walking backwards
		if (state.direction === 'prev') {
			await navigate('prev');
		}
		setTimeout(render, UNDO_WINDOW + 100);
	});

	const removeIfSettled = (kind) => {
		if (Date.now() - state.photoChangedAt >= REMOVE_GRACE) {
			removeCurrent(kind);
		}
	};

	const trashCurrent = () => removeIfSettled('trash');
	const archiveCurrent = () => removeIfSettled('archive');
	const lockCurrent = () => removeIfSettled('lock');

	const undoTrash = () => runExclusive('undo', async () => {
		const button = [...document.querySelectorAll(SELECTORS.toastButton)]
			.find((candidate) => !ui.root.contains(candidate) && isVisible(candidate));
		// The keyboard shortcut still arrives after the window closed, when the toast may belong to something else
		if (!state.lastTrashAt || Date.now() - state.lastTrashAt > UNDO_WINDOW || !button) {
			showToast('Rückgängig ist hier nicht mehr möglich', 4000);
			return;
		}
		button.click();
		// The viewer stays where it is, so wait for the toast to close and step back onto the restored photo
		await waitFor(() => !button.isConnected || !isVisible(button), NAV_TIMEOUT * 2);
		state.lastTrashAt = 0;
		bumpStat(state.lastRemovalStat, -1);
		await navigate(opposite(state.lastTrashDirection));
		showToast('Wiederhergestellt');
	});

	const toggleHidden = () => {
		state.hidden = !state.hidden;
		render();
	};

	const toggleFullscreen = async () => {
		try {
			if (document.fullscreenElement) {
				await document.exitFullscreen();
			} else {
				await document.documentElement.requestFullscreen();
			}
		} catch (error) {
			console.warn(LOG_PREFIX, 'Fullscreen failed', error);
		}
	};

	// ───────────────────────── Mode control ─────────────────────────

	const start = () => {
		if (!isPhotoPath()) {
			return;
		}
		state.active = true;
		state.hidden = false;
		state.pendingStart = false;
		sessionStorage.setItem(SESSION_ACTIVE, '1');
		saveResume();
		render();
		enableInfo().catch((error) => console.warn(LOG_PREFIX, 'Photo info unavailable', error));
	};

	const stop = () => {
		state.active = false;
		sessionStorage.removeItem(SESSION_ACTIVE);
		disableInfo();
		render();
	};

	const resumeTriage = () => {
		const resume = loadResume();
		if (!resume?.path) {
			return;
		}
		sessionStorage.setItem(SESSION_ACTIVE, '1');
		location.assign(resume.path);
	};

	const startAtFirstVisible = () => {
		const link = [...document.querySelectorAll(SELECTORS.gridPhoto)].find((candidate) => {
			const rect = candidate.getBoundingClientRect();
			return rect.width > 0 && rect.bottom > 80 && rect.top < innerHeight;
		});
		if (!link) {
			showToast('Kein Foto im sichtbaren Bereich gefunden');
			return;
		}
		state.pendingStart = true;
		state.menuOpen = false;
		link.click();
	};

	const handlePillClick = () => {
		if (state.active) {
			toggleHidden();
		} else if (isPhotoPath()) {
			start();
		} else {
			state.menuOpen = !state.menuOpen;
			if (state.menuOpen) {
				renderMenu();
			}
			render();
		}
	};

	const handleLocationChange = () => {
		const onPhoto = isPhotoPath();
		state.photoChangedAt = Date.now();
		if (state.active) {
			if (onPhoto) {
				saveResume();
			} else {
				stop();
			}
		} else if (onPhoto && state.pendingStart) {
			start();
		}
		render();
	};

	// ───────────────────────── Keyboard ─────────────────────────

	const ACTIONS = {
		keep: keepCurrent,
		back: goBack,
		direction: toggleDirection,
		trash: trashCurrent,
		archive: archiveCurrent,
		lock: lockCurrent,
		undo: undoTrash,
		hide: toggleHidden,
		fullscreen: toggleFullscreen,
		exit: stop
	};

	const ARROW_DIRECTIONS = { arrowright: 'next', arrowleft: 'prev' };

	const isTyping = (target) => target instanceof HTMLElement
		&& (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));

	const handleKeydown = (event) => {
		// Synthetic events are our own navigation keys and must reach Google Photos untouched
		if (!event.isTrusted || event.ctrlKey || event.metaKey || event.altKey || isTyping(event.target)) {
			return;
		}
		const key = event.key.toLowerCase();
		if (!state.active) {
			if (key === 't' && isPhotoPath()) {
				event.preventDefault();
				event.stopImmediatePropagation();
				start();
			}
			return;
		}
		if (findDialogs().length > 0) {
			return;
		}
		// Arrow keys stay physical: the one pointing in the walking direction keeps, the other steps back
		const action = key in ARROW_DIRECTIONS
			? (ARROW_DIRECTIONS[key] === state.direction ? 'keep' : 'back')
			: Object.keys(KEYS).find((name) => KEYS[name].includes(key));
		if (!action) {
			return;
		}
		event.preventDefault();
		event.stopImmediatePropagation();
		showPressed(action);
		// Holding a key may skip through photos but must never trash several in a row
		if (event.repeat && action !== 'keep' && action !== 'back') {
			return;
		}
		ACTIONS[action]();
	};

	// ───────────────────────── Init ─────────────────────────

	const init = () => {
		buildUi();
		window.addEventListener('keydown', handleKeydown, true);
		window.addEventListener('popstate', handleLocationChange);
		window.navigation?.addEventListener('currententrychange', handleLocationChange);

		const shouldContinue = sessionStorage.getItem(SESSION_ACTIVE) === '1';
		sessionStorage.removeItem(SESSION_ACTIVE);
		if (shouldContinue && isPhotoPath()) {
			start();
		}
		render();
	};

	try {
		init();
	} catch (error) {
		console.error(LOG_PREFIX, 'Init failed', error);
	}
})();
