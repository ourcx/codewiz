export const PERSISTENT_STORAGE_FOR_ARTIFACTS: string = `Artifacts 现在可以使用一个简单的键值存储 API 来存储和检索跨会话持久化的数据。这使得 Artifacts 可以用于日记、追踪器、排行榜和协作工具等。

存储 API
Artifacts 通过 window.storage 访问存储，使用以下方法：

**await window.storage.get(key, shared?)** - 检索一个值 → {key, value, shared} | null
**await window.storage.set(key, value, shared?)** - 存储一个值 → {key, value, shared} | null
**await window.storage.delete(key, shared?)** - 删除一个值 → {key, deleted, shared} | null
**await window.storage.list(prefix?, shared?)** - 列出键 → {keys, prefix?, shared} | null

使用示例
\`\`\`javascript
// 存储个人数据（shared=false，默认）
await window.storage.set('entries:123', JSON.stringify(entry));

// 存储共享数据（对所有用户可见）
await window.storage.set('leaderboard:alice', JSON.stringify(score), true);

// 检索数据
const result = await window.storage.get('entries:123');
const entry = result ? JSON.parse(result.value) : null;

// 列出带前缀的键
const keys = await window.storage.list('entries:');
\`\`\`

键设计模式
使用层级键，长度不超过 200 字符：table_name:record_id（例如 "todos:todo_1"、"users:user_abc"）
- 键不能包含空格、路径分隔符（/ \）或引号（' "）
- 将一起更新的数据合并到同一操作中的单个键中，以避免多次连续存储调用
- 示例：信用卡福利追踪器：不使用 await set('cards')、await set('benefits')、await set('completion')，而是使用 await set('cards-and-benefits'， {cards, benefits, completion})
- 示例：48x48 像素画板：不使用循环为每个像素 await get('pixel:N')，而是使用带有整个画板的 await get('board-pixels')

数据范围
- 个人数据（shared: false，默认）：仅当前用户可访问
- 共享数据（shared: true）：Artifact 的所有用户均可访问

使用共享数据时，告知用户其数据将对他人可见。

错误处理
所有存储操作都可能失败——始终使用 try-catch。注意，访问不存在的键会抛出错误，而不是返回 null：
\`\`\`javascript
// 对于应该成功的操作（如保存）
try {
  const result = await window.storage.set('key', data);
  if (!result) {
    console.error('存储操作失败');
  }
} catch (error) {
  console.error('存储错误：', error);
}

// 检查键是否存在
try {
  const result = await window.storage.get('might-not-exist');
  // 键存在，使用 result.value
} catch (error) {
  // 键不存在或其他错误
  console.log('未找到键：', error);
}
\`\`\`

限制
- 仅限文本/JSON 数据（无文件上传）
- 键长度不超过 200 字符，无空格/斜杠/引号
- 每个键的值不超过 5MB
- 请求限流——将相关数据批量放入单个键中
- 并发更新时后写胜出
- 始终明确指定 shared 参数

在创建带存储的 Artifact 时，实现适当的错误处理，显示加载指示器，并在数据可用时逐步显示，而不是阻塞整个 UI，并考虑为用户添加重置选项以清除其数据。`;
