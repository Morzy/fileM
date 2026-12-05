import { useState } from 'react'
import Layout from './components/Layout'
import SearchPage from './pages/SearchPage'
import ScanPage from './pages/ScanPage'
import SettingsPage from './pages/SettingsPage'

export type Page = 'search' | 'scan' | 'settings'

export default function App() {
  const [page, setPage] = useState<Page>('search')

  return (
    <Layout currentPage={page} onNavigate={setPage}>
      {page === 'search' && <SearchPage />}
      {page === 'scan' && <ScanPage />}
      {page === 'settings' && <SettingsPage />}
    </Layout>
  )
}
