// ==UserScript==
// @name         1110101 · Reddit hide blocked users
// @namespace    1110101
// @version      1.1.2
// @description  Completely hides comments and posts from blocked users on Reddit (old, new, sh)
// @author       1110101@oczc.de
// @match        https://*.reddit.com/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=reddit.com
// @grant        none
// @run-at       document-idle
// @license      MIT
// @downloadURL  https://raw.githubusercontent.com/1110101/tampermonkey_personal_scripts/main/Reddit%20hide%20blocked%20users.user.js
// @updateURL    https://raw.githubusercontent.com/1110101/tampermonkey_personal_scripts/main/Reddit%20hide%20blocked%20users.user.js
// ==/UserScript==

(function () {
	'use strict';

	// Inject CSS for instant hiding where supported to avoid content flashing
	const style = document.createElement('style');
	style.textContent = `
		shreddit-post[is-blocked],
		shreddit-comment[is-blocked] {
			display: none !important;
		}
	`;
	(document.head || document.documentElement).appendChild(style);

	// Only match labels owned by this element, not by nested replies (which would hide the whole parent thread)
	function hasOwnBlockedLabel(element) {
		const tag = element.localName;
		return Array.from(element.querySelectorAll('svg[icon-name="block"] + span')).some(
			label => label.closest(tag) === element && label.textContent.trim().toLowerCase() === 'blocked user'
		);
	}

	function hideAll(root = document) {
		if (!root || !root.querySelectorAll) {
			return;
		}

		const things = (root.matches?.('.thing.collapsed-for-reason') ? [root] : [])
			.concat(Array.from(root.querySelectorAll('.thing.collapsed-for-reason')));
		for (const thing of things) {
			const reason = thing.querySelector('.collapsed-reason');
			if (reason?.textContent.trim().toLowerCase() === 'blocked user') {
				thing.style.display = 'none';
			}
		}

		const comments = (root.matches?.('shreddit-comment') ? [root] : [])
			.concat(Array.from(root.querySelectorAll('shreddit-comment')));
		for (const comment of comments) {
			if (comment.hasAttribute('is-blocked') || hasOwnBlockedLabel(comment)) {
				comment.style.display = 'none';
			}
		}

		const posts = (root.matches?.('shreddit-post') ? [root] : [])
			.concat(Array.from(root.querySelectorAll('shreddit-post')));
		for (const post of posts) {
			if (post.hasAttribute('is-blocked') || hasOwnBlockedLabel(post)) {
				post.style.display = 'none';
			}
		}
	}

	if (!document.body) {
		return;
	}

	hideAll();

	const observer = new MutationObserver(mutations => {
		for (const mutation of mutations) {
			for (const node of mutation.addedNodes) {
				try {
					if (node.nodeType === Node.ELEMENT_NODE) {
						hideAll(node);
					}
				} catch (e) {
					console.error('[Reddit hide blocked users] observer error:', e);
				}
			}
		}
	});
	observer.observe(document.body, { childList: true, subtree: true });
})();