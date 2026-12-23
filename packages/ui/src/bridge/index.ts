export * from './types.js';
export { WsBridge, type WsBridgeOptions } from './ws-bridge.js';
export {
	TauriBridge,
	getTauriInvoke,
	invokeTauriCommand,
	isTauriHost,
	type TauriBridgeOptions,
} from './tauri-bridge.js';
export { VsCodeBridge, isVsCodeHost, type VsCodeBridgeOptions } from './vscode-bridge.js';
export {
	BridgeProvider,
	useBridge,
	useBridgeState,
	useBridgeStream,
	useConnectionStatus,
	type BridgeProviderProps,
} from './react.js';

import type { CodeWizBridge } from './types.js';
import { isTauriHost, TauriBridge, type TauriBridgeOptions } from './tauri-bridge.js';
import { isVsCodeHost, VsCodeBridge, type VsCodeBridgeOptions } from './vscode-bridge.js';
import { WsBridge, type WsBridgeOptions } from './ws-bridge.js';

export interface AutoBridgeOptions {
	tauri?: TauriBridgeOptions;
	vscode?: VsCodeBridgeOptions;
	ws?: WsBridgeOptions;
}

/**
 * Automatically instantiates the appropriate bridge for the current host environment
 * (Tauri desktop -> VS Code webview -> Web/PWA WebSocket).
 */
export function createAutoBridge(options: AutoBridgeOptions = {}): CodeWizBridge {
	if (isTauriHost()) {
		return new TauriBridge(options.tauri);
	}
	if (isVsCodeHost()) {
		return new VsCodeBridge(options.vscode);
	}
	const defaultHttpUrl =
		typeof window !== 'undefined' && window.location?.origin?.startsWith('http')
			? window.location.origin
			: 'http://127.0.0.1:4876';
	return new WsBridge(options.ws ?? { httpUrl: defaultHttpUrl });
}
