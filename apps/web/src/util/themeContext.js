import { createContext, useContext } from 'react';

export const THEME_STORAGE_KEY = 'designround_theme';

export const ThemeContext = createContext({
  theme: 'light',
  isDark: false,
  toggleTheme: () => {},
  setTheme: () => {},
});

export function useTheme() {
  return useContext(ThemeContext);
}
