import * as Sentry from '@sentry/node';
import type { ErrorEvent } from '@sentry/node';
import { closeSentry, initSentry, reportError, sentryOptions } from './sentry';

const CONFIG = {
  dsn: 'https://key@o1.ingest.sentry.io/1',
  environment: 'test',
  release: null,
};

describe('error reporting', () => {
  afterEach(async () => {
    await closeSentry(100);
  });

  it('is never initialised without a DSN, and reporting is then a no-op', () => {
    expect(initSentry(null)).toBe(false);
    expect(Sentry.getClient()).toBeUndefined();
    expect(() => reportError(new Error('x'), { requestId: 'r' })).not.toThrow();
    expect(process.listenerCount('unhandledRejection')).toBe(0);
  });

  it('installs no default integrations, no hooks and no data collection', () => {
    const options = sentryOptions(CONFIG, 'api');
    expect(
      (options.integrations as { name: string }[]).map((i) => i.name),
    ).toEqual(['LinkedErrors', 'Dedupe']);
    expect(options.enableRuntimeChannelInjection).toBe(false);
    expect(options.enableOpenTelemetrySetup).toBe(false);
    expect(options.maxBreadcrumbs).toBe(0);
    expect(options.tracesSampleRate).toBeUndefined();
    expect(options.dataCollection).toMatchObject({
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      stackFrameVariables: false,
    });
  });

  it('when on, sends only a scrubbed event and adds no global handlers', async () => {
    const before = {
      rejection: process.listenerCount('unhandledRejection'),
      exception: process.listenerCount('uncaughtException'),
    };
    const sent: ErrorEvent[] = [];
    Sentry.initWithoutDefaultIntegrations({
      ...sentryOptions(CONFIG, 'api'),
      beforeSend: (event, hint) => {
        const scrubbed = sentryOptions(CONFIG, 'api').beforeSend!(event, hint);
        sent.push(scrubbed as ErrorEvent);
        return null; // nothing leaves the test
      },
    });
    const installed = Sentry.getClient()!
      .getOptions()
      .integrations.map((i) => i.name);
    expect(installed).not.toEqual(
      expect.arrayContaining([
        'Http',
        'Express',
        'Console',
        'OnUnhandledRejection',
      ]),
    );
    expect(process.listenerCount('unhandledRejection')).toBe(before.rejection);
    expect(process.listenerCount('uncaughtException')).toBe(before.exception);

    reportError(new Error('no user for +919876543210 / a@b.in'), {
      requestId: 'req-12345678',
      route: '/identity/users/:id',
      userId: undefined,
      phone: '+919876543210',
    });
    await Sentry.flush(500);

    expect(sent).toHaveLength(1);
    const event = sent[0];
    expect(event.exception?.values?.[0].value).toBe(
      'no user for [phone…10] / [email@b.in]',
    );
    expect(event.tags).toEqual({
      service: 'api',
      requestId: 'req-12345678',
      route: '/identity/users/:id',
    });
    expect(event.user).toBeUndefined();
    expect(event.request).toBeUndefined();
    expect(event.breadcrumbs).toBeUndefined();
    expect(event.server_name).toBeUndefined();
    expect(JSON.stringify(event)).not.toMatch(/9876543210|a@b\.in/);
  });
});
