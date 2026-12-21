/** @type {import('tailwindcss').Config} */

export default {
  content: ["./src/**/*.{js,jsx,ts,tsx}", "./index.html"],
  theme: {
    extend: {
      colors: {
        desert: "#E9F3FC",
        "desert-green-light": "#3D5578",
      },
    },
  },
};
