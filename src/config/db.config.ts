import 'dotenv/config';
import { DataSource, DataSourceOptions } from 'typeorm';
import { entities } from '../entities';
import logger from './logger';

const isTestEnv =
  process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'homolog';

const MAX_RETRIES = 3;

// The entities are applied to the database only on a developer's own machine. On Vercel, and against any remote host,
// the API connects and changes nothing: what would change is rehearsed with scripts/db-schema.mjs in the workspace.
const syncsSchema =
  process.env.NODE_ENV === 'development' &&
  !process.env.VERCEL &&
  ['localhost', '127.0.0.1'].includes(process.env.DB_HOST || 'localhost');

const baseConfig: Partial<DataSourceOptions> = {
  type: 'postgres',
  entities,
  migrations: [__dirname + '/../migrations/*.{js,ts}'],
  synchronize: syncsSchema,
  installExtensions: syncsSchema,
  ssl: {
    rejectUnauthorized: false,
  },
  extra: {
    max: Number(process.env.DB_MAX_CONNECTION) || 10,
    connectionTimeoutMillis: 60000,
    idleTimeoutMillis: 60000,
    keepAlive: true,
  },
};

function parseDatabaseUrl(url: string) {
  try {
    // Handle both postgres:// and postgresql:// protocols
    const withoutProtocol = url.replace(/^postgres(ql)?:\/\//, '');

    // Split by @ to separate auth from server
    const [auth, serverPart] = withoutProtocol.split('@');

    // Handle password with special characters
    const username = auth.split(':')[0];
    const password = auth.split(':').slice(1).join(':');

    let host, port, database;

    // Remove query parameters from serverPart
    const [serverWithoutQuery] = serverPart.split('?');

    if (serverWithoutQuery.includes(':')) {
      const [hostPort, db] = serverWithoutQuery.split('/');
      const [hostPart, portPart] = hostPort.split(':');
      host = hostPart;
      port = parseInt(portPart, 10);
      database = db;
    } else {
      const [hostPart, db] = serverWithoutQuery.split('/');
      host = hostPart;
      port = 5432;
      database = db;
    }

    return {
      host,
      port,
      username,
      password,
      database,
    };
  } catch (error) {
    throw new Error(
      `Falha ao analisar a URL do banco de dados: ${error.message}`
    );
  }
}

// In development, use individual variables; in production, use full URLs
const isDevelopment = process.env.NODE_ENV === 'development';

logger.info(
  { env: process.env.NODE_ENV, hasWriteUrl: !!process.env.DATABASE_URL_WRITE, hasReadUrl: !!process.env.DATABASE_URL_READ },
  'db_config_init'
);

const writeConfig = isDevelopment
  ? {
      ...baseConfig,
      host: process.env.DB_HOST || 'localhost',
      port: Number(process.env.DB_PORT) || 5432,
      username: process.env.DB_USER || 'root',
      password: process.env.DB_PASSWORD || '',
      database: process.env.DB_NAME || 'test',
    }
  : process.env.DATABASE_URL_WRITE
    ? { ...baseConfig, ...parseDatabaseUrl(process.env.DATABASE_URL_WRITE) }
    : {
        ...baseConfig,
        host: process.env.DB_HOST || 'localhost',
        port: Number(process.env.DB_PORT) || 5432,
        username: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        database: process.env.DB_NAME || 'test',
      };

const readConfig = isDevelopment
  ? writeConfig
  : process.env.DATABASE_URL_READ
    ? { ...baseConfig, ...parseDatabaseUrl(process.env.DATABASE_URL_READ) }
    : writeConfig;

logger.debug(
  { writeHost: (writeConfig as any).host, readHost: (readConfig as any).host },
  'db_config_resolved'
);

export const WriteDataSource = new DataSource(writeConfig as DataSourceOptions);
export const ReadDataSource = new DataSource(readConfig as DataSourceOptions);
export const connectionSource = WriteDataSource;

async function connectWithRetry(
  dataSource: DataSource,
  name: string,
  maxRetries = MAX_RETRIES,
  delay = 2000
) {
  let retries = 0;

  while (retries < maxRetries) {
    try {
      if (!dataSource.isInitialized) {
        await dataSource.initialize();
        logger.info(`${name} Database connected successfully`);
        return true;
      }
      return true;
    } catch (error) {
      retries++;
      logger.warn(
        {
          error: {
            message: error.message,
            code: error.code,
          },
          retries,
          maxRetries,
        },
        `Failed to connect to ${name} Database. Retrying in ${delay}ms...`
      );

      if (retries >= maxRetries) {
        logger.error(
          `Maximum retries (${maxRetries}) reached for ${name} Database`
        );
        throw error;
      }

      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

export async function connect() {
  try {
    await connectWithRetry(WriteDataSource, 'Write');
    await connectWithRetry(ReadDataSource, 'Read');
  } catch (error) {
    logger.error(
      {
        error: {
          message: error.message,
          stack: error.stack,
          code: error.code,
          detail: error.detail,
        },
      },
      'Error connecting to database'
    );
    throw error;
  }
}

export async function disconnect() {
  try {
    if (WriteDataSource.isInitialized) await WriteDataSource.destroy();
    if (ReadDataSource.isInitialized) await ReadDataSource.destroy();
    logger.info('Databases disconnected');
  } catch (error) {
    logger.error('Error disconnecting databases', error);
  }
}

process.on('SIGINT', async () => {
  await disconnect();
  process.exit(0);
});
