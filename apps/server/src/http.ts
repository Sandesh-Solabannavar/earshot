import { timingSafeEqual } from 'node:crypto';
import { Api } from '@earshot/contracts';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Redacted from 'effect/Redacted';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as HttpServer from 'effect/http/HttpServer';
import * as HttpServerRequest from 'effect/http/HttpServerRequest';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import * as HttpStaticServer from 'effect/http/HttpStaticServer';
import type * as Rpc from 'effect/rpc/Rpc';
import type * as RpcGroup from 'effect/rpc/RpcGroup';
import * as RpcSerialization from 'effect/rpc/RpcSerialization';
import * as RpcServer from 'effect/rpc/RpcServer';
import { ServerConfig } from './config.ts';

/** The port is chosen by the system, so it is only known once the server listens. */
export const boundPort = Effect.map(HttpServer.HttpServer, ({ address }) => {
    if (!('port' in address)) throw new Error('The server must listen on a TCP port');
    return address.port;
});

const isSameToken = (given: string, expected: string) => {
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
};

const socketRoute = Layer.unwrap(
    Effect.gen(function* () {
        const { token, allowedOrigin } = yield* ServerConfig;
        const origins = [`http://127.0.0.1:${yield* boundPort}`, allowedOrigin];
        const isAllowed = (request: HttpServerRequest.HttpServerRequest) => {
            const { origin } = request.headers;
            // Not `new URL`: it throws on some paths the router accepts as /ws, with the token in the error.
            const given = new URLSearchParams(request.url.replace(/^[^?]*/, '')).get('token');
            return origin !== undefined && origins.includes(origin) && given !== null && isSameToken(given, Redacted.value(token));
        };

        // Built once here: building it per request fails.
        const ws = yield* RpcServer.toHttpEffectWebsocket(Api);
        return HttpRouter.add(
            'GET',
            '/ws',
            Effect.gen(function* () {
                const request = yield* HttpServerRequest.HttpServerRequest;
                if (!isAllowed(request)) return HttpServerResponse.empty({ status: 403 });
                return yield* ws;
            })
        );
    })
);

const webRoute = Layer.unwrap(
    Effect.gen(function* () {
        const { webDir } = yield* ServerConfig;
        if (webDir === undefined) return Layer.empty;
        const policy = [
            "default-src 'self'",
            "script-src 'self'",
            "style-src 'self' 'unsafe-inline'",
            "img-src 'self' data: blob:",
            "media-src 'self' blob: mediastream:",
            `connect-src 'self' ws://127.0.0.1:${yield* boundPort}`,
        ].join('; ');
        const withPolicy = HttpRouter.middleware(Effect.map(HttpServerResponse.setHeader('content-security-policy', policy))).layer;
        return HttpStaticServer.layer({ root: webDir }).pipe(Layer.provide(withPolicy));
    })
);

export const layer = <E, R>(handlers: Layer.Layer<Rpc.ToHandler<RpcGroup.Rpcs<typeof Api>>, E, R>) =>
    HttpRouter.serve(Layer.merge(socketRoute, webRoute).pipe(Layer.provide(handlers), Layer.provide(RpcSerialization.layerSchemaBinary())), {
        // The request log would contain the token.
        disableLogger: true,
        disableListenLog: true,
    });
