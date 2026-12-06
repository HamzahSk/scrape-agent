# Tugas: Perbaiki Scraper Scribd dengan Pendekatan Analisis Aplikasi Android (Buffer & Render)

## Tujuan Utama
Perbaiki ulang scraper Scribd agar tidak hanya mengandalkan *preview* publik mentah (yang teksnya sering teracak/terobfuskasi), melainkan mempelajari dan meniru cara **aplikasi Android Scribd** memuat, mendekripsi/memproses payload data menjadi `Buffer`, lalu merender atau menyusun ulang konten dokumen menjadi output yang terstruktur (serta mendukung ekspor/pengunduhan seperti PDF/DOC bila memungkinkan dari data yang berhasil diproses) tanpa login akun berbayar.

## Langkah Analisis & Investigasi
1. **Unduh APK Aplikasi:**
   - Unduh file APK aplikasi Scribd menggunakan Chromium dari:
     `https://com-scribd-app-reader0-docs.id.uptodown.com/android`
2. **Analisis Traffic & Endpoint di Emulator Android:**
   - Jalankan aplikasi di emulator Android dan pantau request/response jaringan (endpoint API, parameter token/format, chunk halaman/aset) saat membuka dan membaca dokumen tanpa login.
   - Catat endpoint yang benar-benar berfungsi untuk pencarian, metadata, dan pengambilan data halaman/dokumen.
3. **Bongkar Mekanisme Data & Dekripsi ke `Buffer`:**
   - Analisis bagaimana aplikasi memproses respons jaringan (encoding, kompresi, enkripsi/obfuscation, atau format aset/halaman) hingga menjadi `Buffer` di memori sebelum ditampilkan/dirender ke layar.
   - Dokumentasikan alur dekripsi/transformasi data tersebut dan bagaimana data halaman dirangkai/dirender.

## Implementasi Scraper
- Bangun/perbarui implementasi scraper mengikuti pola, struktur respons, dan konvensi yang ada pada folder `/scrapers` (serta integrasi CLI/adapter proyek jika relevan).
- Fokus pada alur:
  1. Pencarian dokumen & pembacaan metadata/halaman tanpa login.
  2. Pengambilan dan konversi/dekripsi data dokumen menjadi `Buffer`.
  3. Perenderan/penyusunan hasil dokumen dan dukungan output/unduhan (seperti PDF/DOC atau format terstruktur) dari data yang diproses.
- Tangani error, perubahan token/format, atau batas akses secara jelas dan terstruktur (hindari *silent fail*).

## Aturan Eksekusi & Pengujian
- **Tetap buatkan kode scraper dan modul pendukungnya meskipun ada bagian dekripsi/endpoint yang masih gagal atau belum terpecahkan sepenuhnya**—saya akan menguji dan melanjutkannya langsung di terminal.
- Sertakan catatan teknis temuan analisis APK/network, endpoint yang teridentifikasi, dan bagian mana yang masih butuh penyesuaian lanjutan.


coba unduh document ini
https://www.scribd.com/document/504869410/KUMPULAN-SOAL-MTK-LANJUTAN

pastikan hasilnya beneran pdf atau doc