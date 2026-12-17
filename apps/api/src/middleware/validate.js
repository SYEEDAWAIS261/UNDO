import { z } from 'zod';
import { badRequest } from '../utils/errors.js';

const empty = z.object({});

/**
 * Parses params, query and body with the route's schemas. Handlers read only `req.valid`, so a
 * field that is not declared can never reach a query or an update (mass assignment, operator
 * injection).
 */
export const validate = ({ params, query, body }) => (req, _res, next) => {
  req.valid = {
    params: parse(params || z.object({}).loose(), req.params, 'path'),
    query: parse(query || empty, req.query, 'query'),
    body: body ? parse(body, req.body ?? {}, 'body') : undefined,
  };
  next();
};

function parse(schema, input, location) {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const details = result.error.issues.map((i) => ({ location, field: i.path.join('.'), message: i.message }));
  throw badRequest('VALIDATION_ERROR', details.length === 1 ? describe(details[0]) : 'Some fields are not valid', details);
}

const describe = ({ field, message }) => (field ? `${field}: ${message}` : message);
