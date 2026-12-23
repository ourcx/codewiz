import React from 'react';
import type {
	AppStateSnapshot,
	CodeWizBridge,
	ConnectionStatus,
	StreamFrame,
	StreamTopic,
} from './types.js';

const BridgeContext = React.createContext<CodeWizBridge | null>(null);

export interface BridgeProviderProps {
	bridge: CodeWizBridge;
	autoConnect?: boolean;
	children: React.ReactNode;
}

export function BridgeProvider({ bridge, autoConnect = true, children }: BridgeProviderProps) {
	React.useEffect(() => {
		if (autoConnect) {
			void bridge.connect();
		}
		return () => {
			if (autoConnect) {
				bridge.dispose();
			}
		};
	}, [bridge, autoConnect]);

	return <BridgeContext.Provider value={bridge}>{children}</BridgeContext.Provider>;
}

export function useBridge(): CodeWizBridge {
	const bridge = React.useContext(BridgeContext);
	if (!bridge) {
		throw new Error('useBridge must be used within a BridgeProvider.');
	}
	return bridge;
}

export function useBridgeState(): AppStateSnapshot {
	const bridge = useBridge();
	const [state, setState] = React.useState<AppStateSnapshot>(() => bridge.getState());

	React.useEffect(() => {
		setState(bridge.getState());
		return bridge.subscribe((next) => {
			setState(next);
		});
	}, [bridge]);

	return state;
}

export function useConnectionStatus(): { status: ConnectionStatus; error?: string } {
	const bridge = useBridge();
	const [info, setInfo] = React.useState<{ status: ConnectionStatus; error?: string }>(() => ({
		status: bridge.getConnectionStatus(),
	}));

	React.useEffect(() => {
		setInfo({ status: bridge.getConnectionStatus() });
		return bridge.onConnectionChange((status, error) => {
			setInfo({ status, error });
		});
	}, [bridge]);

	return info;
}

export function useBridgeStream(
	topic: StreamTopic,
	onFrame: (frame: StreamFrame) => void,
	enabled = true,
): void {
	const bridge = useBridge();
	const callbackRef = React.useRef(onFrame);
	callbackRef.current = onFrame;

	React.useEffect(() => {
		if (!enabled) {
			return undefined;
		}
		return bridge.subscribeStream(topic, (frame) => {
			callbackRef.current(frame);
		});
	}, [bridge, topic, enabled]);
}
