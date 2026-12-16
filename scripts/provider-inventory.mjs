import { get_provider_factory, list_builtin_providers } from '../src/engine/providers/registry.ts';

const capabilities = ['text', 'tools', 'schema', 'streaming', 'image_input', 'reasoning', 'structured_output'];
const init = { api_key: 'fixture', region: 'us-east-1', base_url: 'http://localhost:1234' };
export const inventory = [];
for (const name of list_builtin_providers()) {
  const factory = get_provider_factory(name);
  const preferred = factory(init).kind;
  const kinds = new Set([preferred]);
  if (preferred !== 'external') {
    for (const transport of ['native', 'ai_sdk']) {
      try {
        kinds.add(factory({ ...init, transport }).kind);
      } catch (error) {
        if (error.kind !== 'engine_config_error' || !error.message.includes('transport')) throw error;
      }
    }
  }
  for (const kind of kinds) {
    const adapter = factory(kind === preferred ? init : { ...init, transport: kind });
    const supported = capabilities.filter((feature) => adapter.supports(feature));
    inventory.push({ name, kind, preferred: kind === preferred, supported });
  }
}
