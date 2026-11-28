// ==UserScript==
// @name         1110101 · CorporateBenefits Toolkit
// @namespace    1110101
// @version      1.3.1
// @description  Sort and filter offers by discount, open shop buttons directly without the redirect overlay, auto-accept login disclaimer
// @author       1110101@oczc.de
// @match        https://*.mitarbeiterangebote.de/
// @match        https://*.mitarbeiterangebote.de/overview/*
// @match        https://*.mitarbeiterangebote.de/search*
// @match        https://*.mitarbeiterangebote.de/offer/*
// @match        https://*.mitarbeiterangebote.de/generic-link*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=mitarbeiterangebote.de
// @grant        GM_addStyle
// @run-at       document-idle
// @noframes
// @license      MIT
// @downloadURL  https://raw.githubusercontent.com/1110101/tampermonkey_personal_scripts/main/CorporateBenefits%20Toolkit.user.js
// @updateURL    https://raw.githubusercontent.com/1110101/tampermonkey_personal_scripts/main/CorporateBenefits%20Toolkit.user.js
// ==/UserScript==

/**
 * README / Features:
 *
 * 1. Ad Blocker: Hides banner advertisements (e.g. the skyscraper on category pages).
 * 2. Sorting by Discount: Parses the discount text (e.g. "< 25% Rabatt") and sorts every offer list by highest or lowest discount.
 *    Sub-category lists and their "Alle X Angebote anzeigen" collapsing keep working.
 * 3. Dynamic Filtering: Splits all discounts into Low/Medium/High tertiles and filters offers; empty sections are hidden.
 * 4. Shop Button Fixer: "Onlineshop" buttons open the shop directly in a new tab, skipping the redirect overlay and its
 *    "Akzeptieren" step. The site needs a signed redirect URL for this, which is requested on click.
 * 5. Disclaimer: Auto-accepts the login disclaimer.
 */

(function () {
	'use strict';

	const LOG_PREFIX = '[CorporateBenefits Toolkit]';

	const SELECTORS = {
		categoryContent: '.cbg3-category--content',
		searchContent: '.cbg3-search--offers',
		listItem: '.cbg3-list-item',
		discount: '.cbg3-list-item--discount p',
		subcategory: '.cbg3-category--subcategory',
		section: '.cbg3-content',
		contractButton: '.cbg3-contract--button button',
		shopButton: '.cbg3-icon--shop button[data-href]:not(.cbg3-code-request)'
	};

	const HIDDEN_LIST_CLASS = 'hidden-list';
	const TOOLBAR_CLASS = 'cb-discount-controls';
	const FILTER_TYPES = ['low', 'medium', 'high'];

	const SORT_STATES = {
		desc: { icon: '↓', label: 'Highest first', next: 'asc' },
		asc: { icon: '↑', label: 'Lowest first', next: 'off' },
		off: { icon: '—', label: 'Sort off', next: 'desc' }
	};

	const state = {
		sort: 'desc',
		filter: 'all',
		bands: null
	};

	GM_addStyle(`
		.cbg3-ad, .cbg3-banner, .cbg3-banner--right {
			display: none !important;
		}
		.${TOOLBAR_CLASS} {
			margin: 0 0 10px;
			padding: 8px;
			background: #f8f9fa;
			border: 1px solid #dee2e6;
			border-radius: 4px;
			display: flex;
			gap: 6px;
			flex-wrap: wrap;
			align-items: center;
			font-size: 12px;
		}
		.${TOOLBAR_CLASS} .cb-label {
			font-weight: bold;
			margin: 0 4px 0 10px;
		}
		.${TOOLBAR_CLASS} button {
			padding: 4px 8px;
			border: 1px solid var(--cb-color);
			background: white;
			color: var(--cb-color);
			border-radius: 4px;
			cursor: pointer;
			font-size: 12px;
			white-space: nowrap;
			transition: background 0.2s, color 0.2s;
		}
		.${TOOLBAR_CLASS} button:hover, .${TOOLBAR_CLASS} button.active {
			background: var(--cb-color);
			color: white;
		}
		.${TOOLBAR_CLASS} button:disabled {
			opacity: 0.4;
			cursor: default;
		}
		.cb-filtered-out {
			display: none !important;
		}
	`);

	// ---------- Discount parsing ----------

	/**
	 * @param {string} text - e.g. "< 25% Rabatt", "15% Rabatt", "> 7% Rabatt"
	 * @returns {number} 0 when no percentage is found
	 */
	function parseDiscountValue(text) {
		const match = text?.match(/(\d+(?:[.,]\d+)?)\s*%/);
		return match ? parseFloat(match[1].replace(',', '.')) : 0;
	}

	/** @param {HTMLElement} item */
	function getDiscount(item) {
		if (item.dataset.cbDiscount === undefined) {
			item.dataset.cbDiscount = parseDiscountValue(item.querySelector(SELECTORS.discount)?.textContent);
		}
		return parseFloat(item.dataset.cbDiscount);
	}

	// ---------- List groups ----------

	function getContainers() {
		return [...document.querySelectorAll(`${SELECTORS.categoryContent}, ${SELECTORS.searchContent}`)];
	}

	/**
	 * Offer lists are the direct parents of list items. A category can hold several (top level + sub-category wrappers).
	 * @returns {HTMLElement[]}
	 */
	function getListGroups() {
		const groups = new Set();
		getContainers().forEach(container => {
			container.querySelectorAll(SELECTORS.listItem).forEach(item => groups.add(item.parentElement));
		});
		return [...groups];
	}

	/** @param {HTMLElement} group */
	function getGroupItems(group) {
		return [...group.children].filter(child => child.matches(SELECTORS.listItem));
	}

	/**
	 * Remember original order and the "collapsed" page size the site uses (items without .hidden-list).
	 * @param {HTMLElement} group
	 */
	function prepareGroup(group) {
		const items = getGroupItems(group);
		items.forEach((item, index) => {
			item.dataset.cbOriginalOrder ??= index;
		});

		if (group.dataset.cbPageSize === undefined) {
			const hiddenCount = items.filter(item => item.classList.contains(HIDDEN_LIST_CLASS)).length;
			group.dataset.cbPageSize = hiddenCount > 0 ? items.length - hiddenCount : -1;
		}
	}

	/** @param {HTMLElement} group */
	function sortGroup(group) {
		const items = getGroupItems(group);
		if (items.length < 2) {
			return;
		}

		const byOriginal = (a, b) => a.dataset.cbOriginalOrder - b.dataset.cbOriginalOrder;
		const compare = {
			desc: (a, b) => getDiscount(b) - getDiscount(a) || byOriginal(a, b),
			asc: (a, b) => getDiscount(a) - getDiscount(b) || byOriginal(a, b),
			off: byOriginal
		}[state.sort];

		// Re-insert in place so siblings like the sub-category "show all" buttons stay after the list
		const anchor = items.at(-1).nextSibling;
		items.sort(compare).forEach(item => group.insertBefore(item, anchor));
	}

	/** @param {HTMLElement} item */
	function matchesFilter(item) {
		if (state.filter === 'all' || !state.bands) {
			return true;
		}
		const value = getDiscount(item);
		return state.bands[state.filter].includes(value);
	}

	/**
	 * Apply filter and re-assign the site's collapse classes by position, so a collapsed list shows the top offers.
	 * @param {HTMLElement} group
	 * @returns {number} number of visible-matching items
	 */
	function layoutGroup(group) {
		const items = getGroupItems(group);
		const pageSize = parseInt(group.dataset.cbPageSize, 10);
		const isCollapsed = pageSize > 0 && items.some(item => item.classList.contains(HIDDEN_LIST_CLASS));
		let shown = 0;

		items.forEach(item => {
			const matches = matchesFilter(item);
			item.classList.toggle('cb-filtered-out', !matches);
			if (isCollapsed) {
				item.classList.toggle(HIDDEN_LIST_CLASS, !matches || shown >= pageSize);
			}
			if (matches) {
				shown++;
			}
		});

		return shown;
	}

	/** Hide sub-categories and whole category sections without any matching offer */
	function updateEmptySections() {
		document.querySelectorAll(SELECTORS.subcategory).forEach(subcategory => {
			const hasMatch = [...subcategory.querySelectorAll(SELECTORS.listItem)].some(matchesFilter);
			subcategory.classList.toggle('cb-filtered-out', !hasMatch);
		});

		document.querySelectorAll(SELECTORS.categoryContent).forEach(content => {
			const section = content.closest(SELECTORS.section) ?? content;
			const items = [...content.querySelectorAll(SELECTORS.listItem)];
			section.classList.toggle('cb-filtered-out', items.length > 0 && !items.some(matchesFilter));
		});
	}

	function applyAll() {
		getListGroups().forEach(group => {
			prepareGroup(group);
			sortGroup(group);
			layoutGroup(group);
		});
		updateEmptySections();
		updateToolbar();
	}

	// ---------- Filter bands ----------

	/**
	 * Split all distinct discount values into three bands with roughly equal offer counts.
	 * @returns {{ low: number[], medium: number[], high: number[] } | null} sorted distinct values per band
	 */
	function calculateBands() {
		const values = getListGroups()
			.flatMap(getGroupItems)
			.map(getDiscount)
			.filter(value => value > 0)
			.sort((a, b) => a - b);

		if (values.length === 0) {
			return null;
		}

		const lowMax = values[Math.floor(values.length / 3)];
		const mediumMax = values[Math.floor((values.length * 2) / 3)];
		const distinct = [...new Set(values)];

		return {
			low: distinct.filter(value => value <= lowMax),
			medium: distinct.filter(value => value > lowMax && value <= mediumMax),
			high: distinct.filter(value => value > mediumMax)
		};
	}

	/** @param {number[]} values */
	function formatBand(values) {
		if (values.length === 0) {
			return '–';
		}
		const [min] = values;
		const max = values.at(-1);
		return min === max ? `${min}%` : `${min}–${max}%`;
	}

	// ---------- Toolbar ----------

	/**
	 * @param {string} text
	 * @param {string} color
	 * @param {Function} onClick
	 */
	function createButton(text, color, onClick) {
		const button = document.createElement('button');
		button.type = 'button';
		button.textContent = text;
		button.style.setProperty('--cb-color', color);
		button.addEventListener('click', onClick);
		return button;
	}

	function createToolbar() {
		const toolbar = document.createElement('div');
		toolbar.className = TOOLBAR_CLASS;

		const sortButton = createButton('', '#007bff', () => {
			state.sort = SORT_STATES[state.sort].next;
			applyAll();
		});
		sortButton.dataset.cbRole = 'sort';

		const label = document.createElement('span');
		label.className = 'cb-label';
		label.textContent = 'Filter:';

		toolbar.append(sortButton, label);

		['all', ...FILTER_TYPES].forEach(filterType => {
			const button = createButton(filterType === 'all' ? 'All' : filterType, '#28a745', () => {
				state.filter = filterType;
				applyAll();
			});
			button.dataset.cbFilter = filterType;
			toolbar.append(button);
		});

		return toolbar;
	}

	function updateToolbar() {
		const toolbar = document.querySelector(`.${TOOLBAR_CLASS}`);
		if (!toolbar) {
			return;
		}

		const sortInfo = SORT_STATES[state.sort];
		const sortButton = toolbar.querySelector('[data-cb-role="sort"]');
		sortButton.textContent = `${sortInfo.icon} ${sortInfo.label}`;
		sortButton.classList.toggle('active', state.sort !== 'off');

		toolbar.querySelectorAll('[data-cb-filter]').forEach(button => {
			const { cbFilter } = button.dataset;
			button.classList.toggle('active', cbFilter === state.filter);
			if (cbFilter !== 'all') {
				const values = state.bands?.[cbFilter] ?? [];
				button.textContent = formatBand(values);
				button.disabled = values.length === 0;
			}
		});
	}

	function ensureToolbar() {
		if (document.querySelector(`.${TOOLBAR_CLASS}`)) {
			return;
		}

		const searchContent = document.querySelector(SELECTORS.searchContent);
		const firstCategory = document.querySelector(SELECTORS.categoryContent);
		const anchor = searchContent ?? firstCategory?.closest(SELECTORS.section) ?? firstCategory;
		anchor?.insertAdjacentElement('beforebegin', createToolbar());
	}

	function initOfferLists() {
		if (getListGroups().length === 0) {
			return;
		}
		state.bands = calculateBands();
		if (state.filter !== 'all' && !state.bands?.[state.filter]?.length) {
			state.filter = 'all';
		}
		ensureToolbar();
		applyAll();
	}

	function watchOfferLists() {
		let timer = null;
		const isListNode = node => node.nodeType === Node.ELEMENT_NODE &&
			(node.matches(`${SELECTORS.categoryContent}, ${SELECTORS.searchContent}`) ||
				node.querySelector(`${SELECTORS.categoryContent}, ${SELECTORS.searchContent}`));

		const observer = new MutationObserver(mutations => {
			if (!mutations.some(mutation => [...mutation.addedNodes].some(isListNode))) {
				return;
			}
			clearTimeout(timer);
			timer = setTimeout(() => {
				try {
					initOfferLists();
				} catch (error) {
					console.error(LOG_PREFIX, 'offer list init failed', error);
				}
			}, 100);
		});
		observer.observe(document.body, { childList: true, subtree: true });

		// The site re-collapses sub-category lists by its original item references, so re-apply our order afterwards
		document.addEventListener('click', event => {
			const group = event.target.closest(SELECTORS.contractButton)
				?.closest(SELECTORS.subcategory)
				?.querySelector(SELECTORS.listItem)?.parentElement;
			if (group) {
				setTimeout(() => layoutGroup(group), 0);
			}
		});

		try {
			initOfferLists();
		} catch (error) {
			console.error(LOG_PREFIX, 'offer list init failed', error);
		}
	}

	// ---------- Shop buttons ----------

	/**
	 * The shop link only works with a signed redirect URL as referrer. The site gets it from /get-iframe-link and shows
	 * it inside an overlay iframe; we open it in a new tab instead, where handleGenericLinkPage() forwards to the shop.
	 * @param {string} shopLink - the raw data-href of the shop button
	 */
	async function openShop(shopLink) {
		const win = window.open('about:blank', '_blank');
		try {
			const response = await fetch('/get-iframe-link', {
				method: 'POST',
				headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
				body: new URLSearchParams({ link: shopLink }).toString()
			});
			if (!response.ok) {
				throw new Error(`HTTP ${response.status}`);
			}
			const signedUrl = new URL((await response.text()).trim(), location.href).href;
			if (win) {
				win.location.href = signedUrl;
			} else {
				location.href = signedUrl;
			}
		} catch (error) {
			console.error(LOG_PREFIX, 'could not get signed shop link', error);
			win?.close();
		}
	}

	function fixShopButtons() {
		document.querySelectorAll(SELECTORS.shopButton).forEach(button => {
			const shopLink = button.getAttribute('data-href');
			if (!shopLink) {
				return;
			}

			const wrapper = button.closest('.cbg3-button--standard');
			if (wrapper) {
				wrapper.classList.remove('cbg3-overlay--open');
				wrapper.removeAttribute('data-overlay-type');
				wrapper.removeAttribute('data-overlay-id');
			}

			const link = document.createElement('a');
			link.href = shopLink;
			link.className = button.className;
			link.append(...button.childNodes);

			const handleOpen = event => {
				if (event.type === 'auxclick' && event.button !== 1) {
					return;
				}
				event.preventDefault();
				event.stopPropagation();
				openShop(shopLink);
			};
			link.addEventListener('click', handleOpen);
			link.addEventListener('auxclick', handleOpen);

			button.replaceWith(link);
		});
	}

	function watchShopButtons() {
		let timer = null;
		const observer = new MutationObserver(mutations => {
			const isButtonNode = node => node.nodeType === Node.ELEMENT_NODE &&
				(node.matches(SELECTORS.shopButton) || node.querySelector(SELECTORS.shopButton));
			const hasNewButton = mutations.some(mutation => [...mutation.addedNodes].some(isButtonNode));
			if (!hasNewButton) {
				return;
			}
			clearTimeout(timer);
			timer = setTimeout(() => {
				try {
					fixShopButtons();
				} catch (error) {
					console.error(LOG_PREFIX, 'shop button fix failed', error);
				}
			}, 100);
		});
		observer.observe(document.body, { childList: true, subtree: true });

		fixShopButtons();
	}

	/**
	 * Signed redirect page opened by openShop(): do what its "Akzeptieren" button does, in the same tab.
	 * The shop link checks that the referrer is the signed URL without the "link" parameter.
	 */
	function handleGenericLinkPage() {
		const url = new URL(location.href);
		const shopLink = url.searchParams.get('link');
		if (!shopLink || !url.searchParams.has('sig')) {
			return;
		}

		url.searchParams.delete('link');
		url.searchParams.set('history', '1');
		history.replaceState({}, '', url.href);
		location.href = shopLink;
	}

	// ---------- Disclaimer ----------

	function dismissDisclaimer() {
		const tryClick = () => {
			const submitButton = document.querySelector('#cbg3-overlay--disclaimer #cbg3-submit');
			submitButton?.click();
			return Boolean(submitButton);
		};

		if (tryClick()) {
			return;
		}

		const observer = new MutationObserver(() => {
			if (tryClick()) {
				observer.disconnect();
			}
		});
		observer.observe(document.body, { childList: true, subtree: true });
		// Stop watching if the disclaimer never shows up
		setTimeout(() => observer.disconnect(), 30000);
	}

	// ---------- Init ----------

	const path = location.pathname;

	if (path.startsWith('/generic-link')) {
		handleGenericLinkPage();
		return;
	}

	dismissDisclaimer();

	if (path.startsWith('/overview/') || path.startsWith('/search')) {
		watchOfferLists();
	} else if (path.startsWith('/offer/')) {
		watchShopButtons();
	}

})();
