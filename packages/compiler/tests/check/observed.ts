// What a check reads and asks, seen where it happens. A component can be read by the compiler, at node:fs, or by the
// type-check server itself, where its readFile callback leaves a file to it; and everything the server does is a request.
// A spec mocks both modules with the wrappers below:
//
//     vi.mock('node:fs', async (original) => (await import('./observed.ts')).observedFs(await original()));
//     vi.mock('typescript7/sync', async (original) => (await import('./observed.ts')).observedApi(await original()));
import { serverFS } from 'typescript7/fs';

type Fs = typeof import('node:fs');
type Sync = typeof import('typescript7/sync');
type Request = (method: string, params: unknown) => unknown;

export const observed = {
    /** Every `.azeroth` file read, as it was named. */
    reads: [] as string[],
    /** Every folder listed by the compiler, as it was named. */
    listed: [] as string[],
    /** Every request sent to the type-check server. */
    requests: [] as string[],
    /** Called with each `.azeroth` file before it is read. */
    beforeRead: undefined as ((file: string) => void) | undefined,
    /** A file or folder whose name ends so cannot be read. */
    unreadable: undefined as string | undefined,
    /** Called with each request before it is sent; what it throws is the server's answer. */
    beforeRequest: undefined as ((method: string) => void) | undefined
};

function read(file: string): void
{
    if (/\.azeroth$/i.test(file))
    {
        observed.beforeRead?.(file);
        observed.reads.push(file);
    }
}

const denied = (file: string): Error => Object.assign(new Error(`EACCES: permission denied, open '${ file }'`), { code: 'EACCES' });
const isUnreadable = (file: unknown): boolean => observed.unreadable !== undefined && String(file).replace(/\\/g, '/').endsWith(observed.unreadable);

export function observedFs(real: Fs): Fs
{
    const refusing = <T extends 'readFileSync' | 'readdirSync'>(name: T): Fs[T] => ((file: string, ...rest: never[]): unknown =>
    {
        if (isUnreadable(file))
        {
            throw denied(String(file));
        }
        if (name === 'readFileSync')
        {
            read(String(file));
        }
        else
        {
            observed.listed.push(String(file).replace(/\\/g, '/'));
        }
        return (real[name] as (...args: unknown[]) => unknown)(file, ...rest);
    }) as Fs[T];
    return { ...real, readFileSync: refusing('readFileSync'), readdirSync: refusing('readdirSync') };
}

export function observedApi(real: Sync): Sync
{
    const API = class extends (real.API as unknown as new (options: { fs?: { readFile: (file: string) => unknown } }) => InstanceType<Sync['API']>)
    {
        constructor(options: { fs?: { readFile: (file: string) => unknown } })
        {
            const { fs } = options;
            if (fs === undefined)
            {
                // The parse server, which reads no file.
                super(options);
                return;
            }
            super({ ...options, fs: { ...fs, readFile: (file) =>
            {
                if (isUnreadable(file))
                {
                    return undefined;
                }
                const answer = fs.readFile(file);
                if (answer === serverFS.useOS)
                {
                    read(file);
                }
                return answer;
            } } });
            const { client } = this as unknown as { client: { apiRequest: Request } };
            const send = client.apiRequest.bind(client);
            client.apiRequest = (method, params): unknown =>
            {
                observed.requests.push(method);
                observed.beforeRequest?.(method);
                return send(method, params);
            };
        }
    };
    return { ...real, API } as unknown as Sync;
}
