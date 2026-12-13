(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./od-sec2-policy.js'));
  else root.OpenDisplayStoreBindings = factory(root.OpenDisplaySec2Policy);
})(typeof self !== 'undefined' ? self : this, function (Policy) {
  'use strict';

  const TYPE = 0xB6;
  const CATALOGUE = Object.freeze({}); // Entries require approval for the exact release board and variant.
  const validId = id => Number.isInteger(id) && id >= 0 && id < 0xFF;
  const equal = (a, b) => a.length === b.length && a.every((value, i) => value === b[i]);

  function enabled(discovery) {
    return !!(discovery && discovery.protoMinor >= 15 && (discovery.capabilities & 0x10));
  }

  function inspect(bytes) {
    const walk = Policy.walk(bytes);
    if (!walk.ok) throw new Error('The complete configuration could not be read: ' + walk.error + '.');
    const records = walk.packets.filter(packet => packet.type === TYPE);
    if (records.length > 1) throw new Error('The configuration contains more than one storage bindings packet.');
    return { packets: walk.packets, binding: records[0] };
  }

  function idsOf(binding) {
    if (!binding) return [];
    const [version, count, ...ids] = binding.body;
    if (version !== 0 || count < 1 || count > 2 || count !== ids.length
        || !ids.every(validId) || new Set(ids).size !== ids.length) {
      throw new Error('The stored binding format cannot be edited by this Toolbox.');
    }
    return ids;
  }

  function build(bytes, packets, binding) {
    const out = Policy.buildBlob(binding ? [...packets, binding] : packets, { version: bytes[2] });
    if (out.length > 0xFFFF) throw new Error('The configuration is too large.');
    out[0] = out.length & 0xFF;
    out[1] = out.length >>> 8;
    return out;
  }

  function preserve(current, proposed) {
    const target = current && inspect(current).binding;
    const { packets, binding } = inspect(proposed);
    if (binding && (!target || !equal(binding.body, target.body))) {
      throw new Error('Storage bindings must be changed on the connected device in Additional storage.');
    }
    if (!target) return proposed;
    return build(proposed, packets.filter(packet => packet.type !== TYPE), target);
  }

  function catalogFor(ident, catalogue = CATALOGUE) {
    return ident?.board ? catalogue[ident.target + ':' + ident.board] || [] : [];
  }

  function hasLegacySd(packets) {
    // A qualifying 0x2B SD record already owns the socket, even with no card present.
    return packets.some(({ type, body }) => type === 0x2B && body[1] === 1 && !(body[3] & 1)
      && body[11] === 0 && [4, 5, 6, 12].every(offset => body[offset] !== 0 && body[offset] !== 0xFF)
      && (body[7] === 0 || body[7] === 0xFF || body[8] <= 1));
  }

  function replace(bytes, requested, discovery, ident, catalogue) {
    if (!enabled(discovery)) throw new Error('This device has not confirmed support for storage bindings.');
    const { packets, binding } = inspect(bytes);
    const current = idsOf(binding);
    if (current.some(id => !discovery.ids.includes(id))) {
      throw new Error('The configured endpoints could not be confirmed by this device.');
    }
    if (requested.length > 2 || !requested.every(validId) || new Set(requested).size !== requested.length) {
      throw new Error('Choose up to two distinct storage endpoints.');
    }
    const approved = new Map(catalogFor(ident, catalogue).map(entry => [entry.id, entry]));
    const added = requested.filter(id => !current.includes(id));
    if (added.some(id => discovery.ids.includes(id) || !approved.has(id))) {
      throw new Error('Choose a board-approved endpoint separate from the device’s existing stores.');
    }
    if (added.length) {
      const backends = requested.map(id => approved.get(id)?.backend);
      if (backends.some(backend => backend !== 'raw' && backend !== 'sd')
          || new Set(backends).size !== backends.length) {
        throw new Error('The endpoints must have distinct, board-approved storage backends.');
      }
      if (backends.includes('sd') && (ident.target === 3 || ident.target === 6 || hasLegacySd(packets))) {
        throw new Error('The additional SD endpoint conflicts with this board or its legacy SD configuration.');
      }
    }
    const next = requested.length
      ? { type: TYPE, number: binding?.number ?? (packets.length & 0xFF),
          body: Uint8Array.of(0, requested.length, ...requested) }
      : null;
    if (equal(current, requested)) return bytes;
    return build(bytes, packets.filter(packet => packet.type !== TYPE), next);
  }

  return { TYPE, enabled, equal, inspect, idsOf, preserve, catalogFor, replace };
});
