// ==UserScript==
// @name         1110101 · Paste to Upload
// @namespace    1110101
// @version      1.1.1
// @description  Ctrl+Shift+V pastes screenshots and copied files from the clipboard into the file upload field under the mouse pointer. Converts to JPEG or PDF if the field requires it.
// @author       1110101@oczc.de
// @match        *://*/*
// @exclude      https://*.reddit.com/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=tampermonkey.net
// @grant        none
// @run-at       document-idle
// @license      MIT
// @downloadURL  https://raw.githubusercontent.com/1110101/tampermonkey_personal_scripts/main/Paste%20to%20Upload.user.js
// @updateURL    https://raw.githubusercontent.com/1110101/tampermonkey_personal_scripts/main/Paste%20to%20Upload.user.js
// ==/UserScript==

(function () {
	'use strict';

	const FILE_INPUT_SELECTOR = 'input[type=file]:not([disabled])';
	const JPEG_QUALITY = 0.92;
	const PX_TO_PT = 0.75;
	const TOAST_DURATION = 3000;
	const TOAST_STYLE = [
		'position:fixed', 'right:16px', 'bottom:16px', 'z-index:2147483647', 'padding:8px 12px',
		'background:#1f2328', 'color:#fff', 'font:13px/1.4 system-ui,sans-serif', 'border-radius:6px',
		'box-shadow:0 2px 8px rgba(0,0,0,.3)', 'pointer-events:none'
	].join(';');

	let hoveredElement = null;
	let isShiftPaste = false;

	// --- Target lookup ---

	function collectFileInputs(root, found = []) {
		if (!root.querySelectorAll) {
			return found;
		}
		for (const element of root.querySelectorAll('*')) {
			if (element.matches(FILE_INPUT_SELECTOR)) {
				found.push(element);
			}
			if (element.shadowRoot) {
				collectFileInputs(element.shadowRoot, found);
			}
		}
		return found;
	}

	// Walks up from the hovered element, crossing open shadow roots, and takes the closest file input
	function findFileInput() {
		let node = hoveredElement?.isConnected ? hoveredElement : document.activeElement;
		const labelControl = node?.closest?.('label')?.control;
		if (labelControl?.type === 'file') {
			return labelControl;
		}
		while (node) {
			if (node.matches?.(FILE_INPUT_SELECTOR)) {
				return node;
			}
			const [firstInput] = collectFileInputs(node);
			if (firstInput) {
				return firstInput;
			}
			node = node.parentNode || node.host;
		}
		return null;
	}

	function getDeepActiveElement() {
		let element = document.activeElement;
		while (element?.shadowRoot?.activeElement) {
			element = element.shadowRoot.activeElement;
		}
		return element;
	}

	// --- File conversion ---

	function isAccepted(input, type, extension) {
		const tokens = (input.accept || '').toLowerCase().split(',').map(token => token.trim()).filter(Boolean);
		if (!tokens.length) {
			return true;
		}
		return tokens.some(token => {
			const isWildcardMatch = token.endsWith('/*') && type.startsWith(token.slice(0, -1));
			return token === type || token === `.${extension}` || isWildcardMatch;
		});
	}

	function getExtension(name) {
		return name.includes('.') ? name.split('.').pop().toLowerCase() : '';
	}

	function getTimestamp() {
		const now = new Date();
		const pad = value => String(value).padStart(2, '0');
		const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
		return `${date}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
	}

	async function convertToJpeg(file) {
		const bitmap = await createImageBitmap(file);
		const canvas = document.createElement('canvas');
		canvas.width = bitmap.width;
		canvas.height = bitmap.height;
		const context = canvas.getContext('2d');
		context.fillStyle = '#fff';
		context.fillRect(0, 0, canvas.width, canvas.height);
		context.drawImage(bitmap, 0, 0);
		bitmap.close();
		const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY));
		if (!blob) {
			// toBlob yields null when the canvas exceeds the browser's size limits
			throw new Error('JPEG conversion failed, image is probably too large');
		}
		return { blob, width: canvas.width, height: canvas.height };
	}

	// Single-page PDF that embeds the JPEG as-is via DCTDecode, avoids pulling in a PDF library
	function buildPdf(jpegBytes, width, height) {
		const encoder = new TextEncoder();
		const pageWidth = Number((width * PX_TO_PT).toFixed(2));
		const pageHeight = Number((height * PX_TO_PT).toFixed(2));
		const content = `q ${pageWidth} 0 0 ${pageHeight} 0 0 cm /Im0 Do Q`;
		const parts = [];
		const offsets = [];
		let position = 0;

		const push = data => {
			const bytes = typeof data === 'string' ? encoder.encode(data) : data;
			parts.push(bytes);
			position += bytes.length;
		};
		const addObject = (id, ...chunks) => {
			offsets[id] = position;
			push(`${id} 0 obj\n`);
			chunks.forEach(push);
			push('\nendobj\n');
		};

		push('%PDF-1.4\n');
		addObject(1, '<< /Type /Catalog /Pages 2 0 R >>');
		addObject(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
		addObject(3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`);
		addObject(4, `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBytes.length} >>\nstream\n`, jpegBytes, '\nendstream');
		addObject(5, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);

		const xrefPosition = position;
		push('xref\n0 6\n0000000000 65535 f \n');
		for (let id = 1; id <= 5; id++) {
			push(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`);
		}
		push(`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefPosition}\n%%EOF\n`);
		return new Blob(parts, { type: 'application/pdf' });
	}

	// Returns the file in a format the input accepts, or null if no conversion is possible
	async function fitFileToInput(file, input) {
		const isImage = file.type.startsWith('image/');
		const isUnnamedScreenshot = isImage && /^image\.\w+$/.test(file.name);
		const baseName = isUnnamedScreenshot ? `screenshot_${getTimestamp()}` : file.name.replace(/\.[^.]+$/, '');
		const extension = getExtension(file.name) || file.type.split('/')[1] || 'bin';

		if (isAccepted(input, file.type, extension)) {
			// Copied files keep their name untouched, only anonymous screenshots get a new one
			return isUnnamedScreenshot ? new File([file], `${baseName}.${extension}`, { type: file.type }) : file;
		}
		if (!isImage) {
			return null;
		}

		const wantsJpeg = isAccepted(input, 'image/jpeg', 'jpg') || isAccepted(input, 'image/jpeg', 'jpeg');
		const wantsPdf = isAccepted(input, 'application/pdf', 'pdf');
		if (!wantsJpeg && !wantsPdf) {
			return null;
		}

		const { blob, width, height } = await convertToJpeg(file);
		if (wantsJpeg) {
			return new File([blob], `${baseName}.jpg`, { type: 'image/jpeg' });
		}
		const pdf = buildPdf(new Uint8Array(await blob.arrayBuffer()), width, height);
		return new File([pdf], `${baseName}.pdf`, { type: 'application/pdf' });
	}

	// Ctrl+Shift+V pastes as plain text, so Chromium strips files from clipboardData; read images directly instead
	async function readClipboardImages() {
		try {
			const files = [];
			for (const item of await navigator.clipboard.read()) {
				const type = item.types.find(itemType => itemType.startsWith('image/'));
				if (type) {
					const blob = await item.getType(type);
					files.push(new File([blob], `image.${type.split('/')[1]}`, { type }));
				}
			}
			return files;
		} catch (error) {
			console.warn('[Paste to Upload] Clipboard read failed', error);
			return [];
		}
	}

	// --- Delivery ---

	function showToast(text) {
		const toast = document.createElement('div');
		toast.textContent = text;
		toast.style.cssText = TOAST_STYLE;
		document.documentElement.append(toast);
		setTimeout(() => toast.remove(), TOAST_DURATION);
	}

	// Never re-adds files already in the input: uploaders treat every change event as new files and would duplicate them
	function fillFileInput(input, files) {
		const transfer = new DataTransfer();
		const added = input.multiple ? files : files.slice(0, 1);
		added.forEach(file => transfer.items.add(file));
		input.files = transfer.files;
		input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
		input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
		return added;
	}

	// Fallback for dropzones without a file input
	function simulateDrop(target, files) {
		const dataTransfer = new DataTransfer();
		files.forEach(file => dataTransfer.items.add(file));
		const options = { bubbles: true, cancelable: true, composed: true, dataTransfer };
		for (const type of ['dragenter', 'dragover', 'drop']) {
			target.dispatchEvent(new DragEvent(type, options));
		}
	}

	// --- Event handlers ---

	function handleMouseOver(event) {
		hoveredElement = event.composedPath()[0] || event.target;
	}

	// The paste event carries no modifier state, so remember whether Shift was held when V was pressed
	function handleKeyDown(event) {
		isShiftPaste = event.shiftKey && (event.ctrlKey || event.metaKey) && event.key?.toLowerCase() === 'v';
	}

	async function handlePaste(event) {
		const isArmed = isShiftPaste;
		isShiftPaste = false;
		if (!isArmed || event.defaultPrevented) {
			return;
		}
		const activeElement = getDeepActiveElement();
		if (activeElement?.isContentEditable) {
			return;
		}
		if (activeElement?.matches?.('input, textarea') && event.clipboardData?.types.includes('text/plain')) {
			return;
		}

		const input = findFileInput();
		if (!input && !hoveredElement?.isConnected) {
			return;
		}
		// Must happen before the first await, the dropTarget is captured for the same reason
		event.preventDefault();
		const dropTarget = hoveredElement;
		const eventFiles = Array.from(event.clipboardData?.files || []);
		const files = eventFiles.length ? eventFiles : await readClipboardImages();
		if (!files.length) {
			showToast('Clipboard contains no image or file');
			return;
		}

		if (!input) {
			simulateDrop(dropTarget, files);
			showToast('No upload field found, tried a drop on the element under the mouse');
			return;
		}

		try {
			const fittedFiles = (await Promise.all(files.map(file => fitFileToInput(file, input)))).filter(Boolean);
			if (!fittedFiles.length) {
				showToast(`Upload field only accepts: ${input.accept}`);
				return;
			}
			const added = fillFileInput(input, fittedFiles);
			showToast(`Pasted: ${added.map(file => file.name).join(', ')}`);
		} catch (error) {
			console.error('[Paste to Upload]', error);
			showToast('Paste failed, see console for details');
		}
	}

	window.addEventListener('mouseover', handleMouseOver, { capture: true, passive: true });
	window.addEventListener('keydown', handleKeyDown, { capture: true, passive: true });
	// Bubble phase on window: pages with their own paste handling call preventDefault first and win
	window.addEventListener('paste', handlePaste);
})();
