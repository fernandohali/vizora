/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        uesb: {
          blue: "#0B2545",
          accent: "#134074",
          light: "#8DA9C4",
          highlight: "#00B4D8"
        }
      }
    },
  },
  plugins: [],
}
