// babel-preset-expo agrega solo el plugin de react-native-worklets (que usa
// Reanimated 4) cuando el paquete está instalado; declararlo acá lo duplicaba.
module.exports = function(api) { api.cache(true); return { presets: ['babel-preset-expo'] }; };
