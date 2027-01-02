import type {
  FastifySchemaCompiler,
  FastifySerializerCompiler,
  FastifyTypeProvider,
} from "fastify";
import { z } from "zod";
import { freeTextFields, inputProblem } from "./input.ts";

/**
 * Lets Fastify validate requests and serialize responses with Zod schemas, and infer the types of
 * `request.body`, `request.params`, `request.query` and of the reply from them.
 *
 * Twenty lines replace the `fastify-type-provider-zod` package, which pulls in `@fastify/swagger`
 * to generate an OpenAPI document: here the contract in contracts/openapi/ comes first, and a test
 * compares the routes and their schemas with it.
 */
export interface ZodTypeProvider extends FastifyTypeProvider {
  readonly validator: this["schema"] extends z.ZodType ? z.output<this["schema"]> : unknown;
  readonly serializer: this["schema"] extends z.ZodType ? z.input<this["schema"]> : unknown;
}

function asZod(schema: unknown, where: string): z.ZodType {
  if (!(schema instanceof z.ZodType)) {
    throw new Error(`${where}: route schemas must be Zod schemas`);
  }
  return schema;
}

/**
 * A failed validation keeps the ZodError: the error handler turns its issues into a problem. What
 * the schema takes is then checked for what no route does (input.ts): a schema says neither which
 * characters a text may hold nor how deep a free-form object may be.
 */
export const validatorCompiler: FastifySchemaCompiler<unknown> = ({ schema, method, url }) => {
  const zod = asZod(schema, `${method} ${url}`);
  const free = freeTextFields(zod);
  return (data: unknown) => {
    const result = zod.safeParse(data);
    if (!result.success) return { error: result.error };
    const problem = inputProblem(data, free);
    return problem === undefined
      ? { value: result.data }
      : // The class that is an Error, as safeParse gives: Fastify answers 400 for an Error only.
        { error: new z.ZodRealError([{ code: "custom", ...problem, input: undefined }]) };
  };
};

/** Replies are checked against their schema too: a handler cannot leak an undocumented field. */
export const serializerCompiler: FastifySerializerCompiler<unknown> = ({ schema, method, url }) => {
  const zod = asZod(schema, `${method} ${url}`);
  return (data: unknown) => {
    const result = zod.safeParse(data);
    if (!result.success) {
      // A server bug, not a client error: the error handler answers 500 and logs the issues.
      throw new Error(`${method} ${url}: the reply does not match its schema`, {
        cause: result.error,
      });
    }
    return JSON.stringify(result.data);
  };
};
