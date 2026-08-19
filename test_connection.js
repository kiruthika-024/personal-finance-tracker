const http = require('http');

console.log('🔍 Diagnostic Started...');
console.log('Checking http://127.0.0.1:3001/api/status...');

http.get('http://127.0.0.1:3001/api/status', (res) => {
  let data = '';
  res.on('data', (chunk) => { data += chunk; });
  res.on('end', () => {
    console.log('✅ Response Status:', res.statusCode);
    console.log('✅ Response Body:', data);
    try {
      const json = JSON.parse(data);
      console.log('✅ Valid JSON detected!');
    } catch (e) {
      console.log('❌ NOT VALID JSON. It looks like HTML or plain text.');
    }
  });
}).on('error', (err) => {
  console.log('❌ Connection Failed:', err.message);
  console.log('Is the backend server running? (Run node server.js first)');
});
