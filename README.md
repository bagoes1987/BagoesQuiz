# BagoesQuiz

Platform pembuat kuis interaktif dari foto/scan lembar soal maupun ketikan manual, terinspirasi dari **Wayground** untuk Guru dan Siswa.

## Fitur Utama

- **Buat Soal dari Foto / Scan (*Scan-to-Quiz*):** Unggah foto kertas ujian, LKS, atau buku paket, putar 90° jika miring, lalu ekstrak otomatis menggunakan **Google Gemini Vision AI** atau **OCR Lokal (Tesseract.js)**.
- **Mode *Smart Crop*:** Potong bagian grafik, rumus, tabel, atau gambar bangun ruang langsung dari halaman scan untuk ditempelkan ke butir soal.
- **Editor Soal Lengkap (4 Jenis Soal):** Ketik dari nol atau sunting bebas soal **Pilihan Ganda (`A-E`)**, **Benar / Salah**, **Isian Singkat** (penilaian otomatis), dan **Esai / Uraian**.
- **Mode Live Kelas & Tugas Mandiri:** Terbitkan kode 6 digit + QR Code, pantau papan skor *real-time* via WebSocket, koreksi jawaban Esai, dan unduh rekap nilai format CSV/Excel.
- **Akomodasi Siswa:** Masuk cepat tanpa daftar akun, dilengkapi fitur **Baca Soal** (suara Bahasa Indonesia) dan **Perbesar Huruf**.

## Cara Menjalankan di Komputer Lokal

```bash
npm install
npm run build
npm start
```

Buka `http://localhost:3000` di peramban:
- **Ruang Guru:** `http://localhost:3000/guru`
- **Pengaturan AI Gemini:** `http://localhost:3000/guru/pengaturan`
- **Halaman Masuk Siswa:** `http://localhost:3000/join`
