// Rotation covers only the stores listed in SECRET_STORES. This test fails when a model gains a field
// that holds an encrypted secret (named "...Encrypted", the project's rule) without being listed.
import mongoose from 'mongoose';
import { describe, expect, it } from 'vitest';
import '../../apps/api/src/models/index.js';
import { SECRET_STORES } from '../../apps/api/src/services/secret-rotation.service.js';

/** Every path, at any depth and in sub-documents, whose last part ends in "Encrypted". */
function encryptedFields(models) {
  const found = [];
  const walk = (modelName, schema, prefix) => {
    schema.eachPath((path, type) => {
      const full = `${prefix}${path}`;
      if (/encrypted$/i.test(full.split('.').at(-1))) found.push(`${modelName}.${full}`);
      if (type.schema) walk(modelName, type.schema, `${full}.`);
    });
  };
  for (const model of models) walk(model.modelName, model.schema, '');
  return found.sort();
}
const listed = () => SECRET_STORES.map((s) => `${s.model.modelName}.${s.field}`).sort();

/** The check the test applies: fields not listed, and listed entries that do not exist. */
function compare(models, stores) {
  const fields = encryptedFields(models);
  const named = stores.map((s) => `${s.model.modelName}.${s.field}`);
  return {
    missingFromStores: fields.filter((f) => !named.includes(f)),
    notAFieldOfTheModel: stores.filter((s) => !s.model.schema.path(s.field)).map((s) => `${s.model.modelName}.${s.field}`),
  };
}

describe('every encrypted field is covered by key rotation', () => {
  const models = mongoose.modelNames().map((name) => mongoose.model(name));

  it('lists every encrypted field of every model, and only real fields', () => {
    expect(models.length).toBeGreaterThan(20); // all models are registered, not just a few
    expect(compare(models, SECRET_STORES)).toEqual({ missingFromStores: [], notAFieldOfTheModel: [] });
    expect(listed()).toEqual(['ApiCredential.secretEncrypted', 'TwoFactor.secretEncrypted', 'WebhookEndpoint.secretEncrypted']);
  });

  it('would notice a new encrypted field, also nested or in a list of sub-documents', () => {
    const scratch = new mongoose.Mongoose(); // not the application's registry
    const Integration = scratch.model('ThirdPartyLink', new scratch.Schema({
      name: String,
      oauth: { tokenEncrypted: String },
      keys: [new scratch.Schema({ valueEncrypted: String })],
    }));
    expect(compare([...models, Integration], SECRET_STORES).missingFromStores)
      .toEqual(['ThirdPartyLink.keys.valueEncrypted', 'ThirdPartyLink.oauth.tokenEncrypted']);
  });

  it('would notice a listed field that does not exist', () => {
    const wrong = [...SECRET_STORES, { model: SECRET_STORES[0].model, field: 'tokenEncrypted' }];
    expect(compare(models, wrong).notAFieldOfTheModel).toEqual(['ApiCredential.tokenEncrypted']);
  });
});
