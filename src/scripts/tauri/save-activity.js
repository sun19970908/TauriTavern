// @ts-check

export const SAVE_ACTIVITY_EVENT = 'tt-save-activity';

/**
 * Native commands that persist user data. Every save eventually goes through
 * `tauri-bridge.invoke`, so classifying commands there covers settings, chats,
 * world info, uploads, extension stores, and direct host writes in one place.
 */
const SAVE_COMMAND_PATTERN = /^(?:(?:begin|append|finish|abort)_(?:settings|chat|world_info|extension_store)_commit|(?:adopt|assign|bulk_merge|create|delete|duplicate|fork|import|install|merge|move|rename|replace|restore|retarget|rotate|save|stage|unassign|update|upload|write)_)/;

const EXACT_SAVE_COMMANDS = new Set([
    'copy_agent_chat_persistent_states',
    'prune_agent_chat_persistent_states',
    'resolve_agent_chat_commit',
    'resolve_agent_persistent_state_metadata_update',
    'set_agent_extension_tool_enabled',
    'set_character_chat_store_json',
    'set_group_chat_store_json',
    'set_image_metadata_folder_thumbnails',
    'set_mcp_server_state',
    'set_mcp_tool_description_override',
    'set_mcp_tool_permission',
]);

/** @param {unknown} command */
export function isSaveInvokeCommand(command) {
    return typeof command === 'string'
        && (SAVE_COMMAND_PATTERN.test(command) || EXACT_SAVE_COMMANDS.has(command));
}

/**
 * @typedef {{ dispatchEvent: (event: Event) => boolean } | null} SaveActivityTarget
 */

/**
 * @param {SaveActivityTarget} [target]
 */
export function createSaveActivityTracker(target = typeof window !== 'undefined' ? window : null) {
    let pending = 0;

    function emit() {
        if (!target || typeof target.dispatchEvent !== 'function' || typeof CustomEvent !== 'function') {
            return;
        }
        try {
            target.dispatchEvent(new CustomEvent(SAVE_ACTIVITY_EVENT, { detail: { pending } }));
        } catch {
            // A broken indicator listener must never affect the save itself.
        }
    }

    return {
        /**
         * @param {unknown} command
         * @param {any} result
         */
        track(command, result) {
            if (!isSaveInvokeCommand(command)) {
                return result;
            }
            pending += 1;
            emit();
            return Promise.resolve(result).finally(() => {
                pending -= 1;
                emit();
            });
        },
        get pending() {
            return pending;
        },
    };
}

const defaultTracker = createSaveActivityTracker();

/**
 * @param {unknown} command
 * @param {any} result
 */
export function trackSaveInvoke(command, result) {
    return defaultTracker.track(command, result);
}
