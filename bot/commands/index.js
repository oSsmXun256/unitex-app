import * as linkPanel from './link-panel.js';
import * as stats from './stats.js';

/** All slash command modules. Each exports { data, execute }. */
export const commands = [linkPanel, stats];

const componentHandlersByPrefix = {
  'link-panel:open': (interaction, ctx) => linkPanel.showLinkModal(interaction, ctx),
  'link-panel:confirm': linkPanel.handleLinkConfirm,
  'link-panel:cancel': linkPanel.handleLinkCancel,
};

export const modalHandlers = {
  'link-panel:modal': linkPanel.handleLinkModal,
};

/** Button / component handlers by custom_id prefix. */
export const componentHandlers = componentHandlersByPrefix;

/** Find an exact or colon-delimited component handler by custom-id prefix. */
export function resolveComponentHandler(customId, handlers = componentHandlers) {
  return Object.entries(handlers).find(([prefix]) => customId === prefix || customId.startsWith(`${prefix}:`)) ?? null;
}
