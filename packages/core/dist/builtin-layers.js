import { loadAnchors } from './anchor-store.js';
import { formatAnchorCatalog } from './anchor-catalog.js';
import { loadSharedOutfits } from './shared-outfit-store.js';
import { registerFeatureLayer } from './feature-layers.js';
import { readWorldbook } from './worldbook-source.js';
import { isWorldbookEntryActive } from './worldbook-activation.js';
/** Only existing user-authored content is sent; neither provider adds instructions. */
export function registerBuiltinLayers() {
    const unregister = [
        registerFeatureLayer({
            id: 'worldbook', title: '世界书',
            async messages(context) {
                const messages = [];
                for (const selected of context.settings?.worldbooks ?? []) {
                    if (!selected.entries.length)
                        continue;
                    const entries = context.libraries
                        ? context.libraries.worldbooks.find(book => book.name === selected.name)?.entries ?? []
                        : await readWorldbook(selected.name, context.signal);
                    context.signal?.throwIfAborted();
                    if (selected.entries.some(id => !entries.some(entry => entry.id === id))) {
                        throw new Error(`世界书“${selected.name}”中有已挂载条目被删除，请重新选择。`);
                    }
                    const active = entries.filter(entry => selected.entries.includes(entry.id) && entry.enabled && entry.content.trim())
                        .filter(entry => isWorldbookEntryActive(entry, context.sourceText ?? ''));
                    // Entries this text switches on differ from send to send, so they follow the stable ones and the other layers.
                    const content = (constant) => active.filter(entry => entry.activation?.constant === constant)
                        .map(entry => entry.content).join('\n\n');
                    const stable = content(true);
                    const triggered = content(false);
                    if (stable)
                        messages.push({ role: 'system', content: stable });
                    if (triggered)
                        messages.push({ role: 'system', content: triggered, defer: true });
                }
                return messages;
            },
        }),
        registerFeatureLayer({
            id: 'anchors', title: '标签锚定',
            async messages(context) {
                const sharedOutfits = context.libraries?.sharedOutfits ?? loadSharedOutfits();
                const anchors = context.libraries?.anchors ?? await loadAnchors();
                context.signal?.throwIfAborted();
                const content = formatAnchorCatalog(anchors, sharedOutfits);
                return content ? [{ role: 'system', content }] : [];
            },
        }),
    ];
    return () => unregister.forEach(stop => stop());
}
