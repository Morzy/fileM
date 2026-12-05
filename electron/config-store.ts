import Store from 'electron-store'

export interface DbConfig {
  host: string
  port: number
  database: string
  user: string
  password: string
}

interface StoreSchema {
  dbConfig: DbConfig | null
}

const store = new Store<StoreSchema>({
  defaults: { dbConfig: null }
})

export function getDbConfig(): DbConfig | null {
  return store.get('dbConfig') as DbConfig | null
}

export function saveDbConfig(config: DbConfig): void {
  store.set('dbConfig', config)
}
