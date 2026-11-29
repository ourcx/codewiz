import type { ExecutionPermissionMode } from './execution-permissions.js';
import type { ChatAssistant, ChatParticipant, DiscussionRounds } from './agent-routing.js';

// 消息队列
export type MsgQueueItem = {
	message: string;
	participants: ChatParticipant[];
	leadAgent?: ChatAssistant;
	discussionRounds?: DiscussionRounds;
	permissionMode?: ExecutionPermissionMode;
};

// 当前项目里没有引入 collections/queue，这里提供一个最小可用队列实现，
// 供扩展侧按先进先出的顺序暂存消息。
class MsgQueue<T> {
	private readonly items: T[] = [];

	enqueue(item: T) {
		this.items.push(item);
	}

	dequeue(): T | undefined {
		return this.items.shift();
	}

	peek(): T | undefined {
		return this.items[0];
	}

	clear() {
		this.items.length = 0;
	}

	get size() {
		return this.items.length;
	}

	/**
	 * 检查队列是否为空
	 */
	isEmpty() {
		return this.size === 0;
	}

	/**
	 * 返回当前队列快照，供 UI 做只读展示。
	 */
	toArray() {
		return [...this.items];
	}
}

export const CreateMsgQueue = new MsgQueue<MsgQueueItem>();
