import { createContext, useContext } from 'react'

/** Historical previews must not reopen live subapp sessions or host relays. */
export const MessageHistoryContext = createContext(false)
export const useMessageHistory = () => useContext(MessageHistoryContext)
