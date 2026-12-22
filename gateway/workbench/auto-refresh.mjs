/** Refresh the loaded chronological prefix plus a bounded newest page. */
export async function readRefreshPages(source, loadedCount, signal) {
    const tasks = [];
    let cursor = null;
    do {
        const page = await source.list(cursor, signal);
        tasks.push(...page.tasks);
        cursor = page.nextAfterTaskId;
    } while (cursor && tasks.length < loadedCount);
    const recent = await source.recent(signal);
    const prefixIds = new Set(tasks.map(task => task.taskId));
    const tail = recent.tasks.filter(task => !prefixIds.has(task.taskId));
    const latest = new Map(recent.tasks.map(task => [task.taskId, task]));
    return { tasks: [...tasks.map(task => latest.get(task.taskId) ?? task), ...tail], nextAfterTaskId: cursor, tailIds: tail.map(task => task.taskId) };
}
