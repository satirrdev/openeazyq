# Rancangan: Learning Loop GampangBot (v1.3.2)

Status: DISETUJUI user 1 Des 2026 dan SUDAH DIBANGUN (Fase 1 + Fase 2)
sebagai v1.3.2 di hari yang sama (penomoran 1.3.2 atas keputusan user;
sempat tertulis 1.4.0 di draf awal lalu direnumber sebelum rilis).
Fase 2 mencakup: alasan 👎 satu ketuk (FB_R), pintasan "Tulis versi kamu"
(FB_W), dan perintah /kontribusi dua langkah (state CONTRIB_QUESTION /
CONTRIB_ANSWER, khusus chat pribadi, perintah lain membatalkan draf).
Tes: tests/test_learn.js 26/26, full suite hijau kecuali 3 kegagalan
safeFetch lama di palner-network (baseline sandbox).
Menunggu restart server oleh user untuk live.
Tanggal: 1 Desember 2026.

## Tujuan

Penjelasan bot makin bagus dari waktu ke waktu dengan memanfaatkan soal dan
penjelasan dari pemakaian nyata, TANPA melatih model. Mekanismenya tiga lapis:
umpan balik user, bank contoh terkurasi admin, dan injeksi contoh sebagai
few-shot ke prompt explain.

Bukan tujuan: melatih/fine-tune model, menyimpan data pribadi user, atau
memakai kontribusi user secara otomatis tanpa kurasi.

## Cara kerja singkat

1. Setiap jawaban explain selesai dikirim, pesan terakhirnya membawa tombol
   👍 👎.
2. 👍 menyimpan pasangan (soal, penjelasan) sebagai KANDIDAT contoh.
   👎 menyimpan pasangan itu ke daftar "perlu diperbaiki" (bukan kandidat).
3. Admin meninjau kandidat di panel: Setujui, Edit dulu, atau Tolak.
4. Saat ada pertanyaan explain baru, bot menyaring contoh yang SUDAH
   DISETUJUI dengan kata kunci (maks 3 kandidat), lalu AI sendiri yang
   mengevaluasi di dalam prompt apakah tiap kandidat benar-benar cocok
   dengan soalnya sebelum memakainya sebagai teladan (dua tahap, lihat
   bagian Pencocokan).
5. Contoh yang disetujui tidak membawa identitas user sama sekali.

## Titik integrasi di kode sekarang

- Explain dipanggil dari `bot.js` (`ask(cleanQuestion, getExplainPrompt(lang), ...)`
  dan jalur explain dari file). Injeksi contoh dilakukan dengan menambahkan
  blok contoh ke system prompt hasil `getExplainPrompt(lang)` di kedua titik
  itu. Berlaku untuk jalur OpenAI maupun Anthropic karena keduanya menerima
  systemPrompt.
- Tombol memakai pola inline keyboard dan `callback_query` yang sudah ada
  (`CHOICE_`, `LANG_`), ditambah prefix baru `FB_`.
- Penyimpanan mengikuti pola `store.js`: satu file JSON baru di `data/`,
  ditulis via file tmp lalu rename, dan menolak diam-diam menimpa file korup.
- Panel menambah satu kartu seksi mengikuti pola seksi Redeem Codes di
  `panel.js`, dengan endpoint API bergaya sama.
- Modul baru `learn.js` memegang semua logika (simpan suara, skor kemiripan,
  format blok contoh) supaya `bot.js` dan `panel.js` tetap tipis.

## Model data: data/learn.json

```json
{
  "records": [
    {
      "id": "lx_8f3ka1",
      "kind": "explain",
      "lang": "id",
      "question": "teks soal/pertanyaan user (maks 2000 char)",
      "answer": "teks penjelasan bot atau kontribusi user (maks 6000 char)",
      "keywords": ["fotosintesis", "kloroplas", "daun"],
      "source": "rating | contribution | admin",
      "up": 3,
      "down": 1,
      "voters": { "8902536982": "up" },
      "status": "candidate | approved | rejected | flagged",
      "uses": 0,
      "createdAt": 1764547200000,
      "approvedAt": null
    }
  ]
}
```

Catatan:
- `voters` hanya untuk mencegah suara ganda; isinya dibuang saat record
  disetujui (contoh resmi anonim).
- Record `flagged` berasal dari 👎; tidak pernah bisa diinjeksikan, hanya
  bahan evaluasi admin. Admin boleh mempromosikan flagged menjadi candidate
  setelah mengedit jawabannya.
- Batas keras: maks 300 record approved, maks 1000 record total; panel
  memberi peringatan saat mendekati batas (server 512MB, file harus kecil).

## Alur suara (👍 👎)

- Tombol menempel di chunk terakhir pesan penjelasan (explain teks maupun
  explain dari file). `sendSmart` diperluas menerima `replyMarkup` untuk
  chunk terakhir dan mengembalikan message_id; pemetaan message_id ke
  record disimpan di memori sesi dan record dibuat saat suara pertama masuk.
  Sebenarnya record dibuat SEBELUM suara: saat penjelasan terkirim, record
  "pending" dibuat di memori (belum ditulis ke disk); suara pertama yang
  masuk menuliskannya ke learn.json. Tanpa suara, tidak ada yang disimpan.
- callback_data: `FB_UP:<id>` dan `FB_DN:<id>` (jauh di bawah batas 64 byte).
- Hanya user yang menerima penjelasan itu yang boleh menilai (dicocokkan
  dengan ownerUserId sesi). Satu user satu suara per record; menekan tombol
  lain mengganti suaranya. Setelah menilai, tombol diganti teks hasil
  ("Terima kasih, dicatat 👍") via editMessageReplyMarkup bila tersedia.
- 👎 membuka keyboard alasan satu ketuk (opsional tapi murah):
  `FB_R:singkat:<id>`, `FB_R:sulit:<id>`, `FB_R:salah:<id>`, `FB_R:lain:<id>`.
  Alasan disimpan sebagai label di record flagged untuk pola evaluasi.

## Kurasi di panel

Seksi baru "Bank Contoh" sejajar Redeem Codes:
- Tab/filter: Kandidat, Disetujui, Ditandai 👎, Semua.
- Tiap baris: cuplikan soal, cuplikan jawaban, bahasa, jumlah 👍 👎, sumber,
  tanggal. Aksi: Lihat penuh (modal), Edit jawaban, Setujui, Tolak, Hapus.
- Statistik ringkas: total kandidat menunggu, total disetujui, suara masuk
  hari ini, contoh paling sering dipakai (kolom `uses`).
- Toggle global "Injeksi contoh: Aktif/Mati" (tersimpan di panel_config,
  setara kill switch; env `LEARN_EXAMPLES=off` menimpa paksa mati).

## Pencocokan dan injeksi contoh (dua tahap)

Kata kunci hanya penyaring awal yang murah, BUKAN penentu akhir. Penentu
akhirnya adalah AI itu sendiri, sesuai keputusan user 1 Des 2026: setelah
kandidat disaring kata kunci, AI mengevaluasi apakah pertanyaan user
benar-benar cocok dengan tiap kandidat sebelum memakainya.

Tahap 1, saringan kata kunci (kode, tanpa biaya model):
- Tokenisasi: lowercase, buang tanda baca, buang stopword ID+EN umum
  (yang, dan, apa, itu, ...), ambil kata unik panjang >= 3.
- Skor contoh approved = jumlah kata kunci yang sama dengan pertanyaan baru,
  ditambah bonus bila kata pertama soal (biasanya mapel/topik) cocok.
- Syarat lolos saringan: skor >= 2 DAN bahasa sama. Ambil 3 skor tertinggi
  sebagai KANDIDAT.

Tahap 2, evaluasi AI (di dalam panggilan explain yang sama, tanpa panggilan
model tambahan):
- Ketiga kandidat disisipkan ke system prompt sebagai blok khusus, dibatasi
  total 1500 karakter, dengan instruksi eksplisit:

```
Contoh kandidat di bawah ini diseleksi kata kunci dan BELUM tentu relevan.
Nilai dulu kecocokan tiap contoh dengan soal pengguna: topik dan konsepnya
harus benar-benar sama. Pakai hanya contoh yang lolos sebagai teladan gaya
dan kedalaman penjelasan. Abaikan contoh yang tidak nyambung seolah tidak
pernah ada, dan jangan menyebut proses penilaian ini ke pengguna.
1. Soal: ...
   Penjelasan: ...
2. Soal: ...
   Penjelasan: ...
```

- Alasan tidak memakai panggilan evaluasi terpisah: biaya dan latensi.
  Setiap explain sudah memakai model gratis yang terbatas; panggilan kedua
  menggandakan beban untuk manfaat yang sebagian besar sudah didapat dari
  instruksi evaluasi di panggilan yang sama. Bila nanti kualitas menuntut,
  mode ketat (panggilan evaluasi terpisah memakai model fallback) bisa
  ditambahkan tanpa mengubah model data.
- Konsekuensi pencatatan: `uses` menghitung contoh yang DITAWARKAN ke model
  (lolos tahap 1), bukan yang pasti dipakai model, karena pemakaian terjadi
  di dalam satu panggilan yang sama. Statistik panel diberi label
  "ditawarkan" agar tidak menyesatkan.
- Cache jawaban (cache.js) tidak berubah: jawaban cache tetap bisa dinilai,
  record menyimpan potret teks jawaban saat itu.

## Fase 2: kontribusi penjelasan dari user

- Perintah `/kontribusi`: bot meminta soal dulu, lalu penjelasan versi user
  (dua langkah, pola state seperti explain). Hasilnya masuk sebagai kandidat
  dengan source `contribution`, tetap wajib kurasi.
- Pintasan: setelah user menekan 👎 dan memilih alasan, bot menawarkan
  tombol "Tulis versi kamu" yang masuk ke alur yang sama dengan soal yang
  sudah terisi.

## Keamanan dan kualitas

- Tidak ada auto-approve. Tidak ada contoh yang dipakai tanpa persetujuan
  admin, ini pagar utama melawan contoh salah konsep.
- Sanitasi: teks dipotong ke batas char, tautan di jawaban kandidat ditandai
  di panel (admin sadar ada link), HTML tidak pernah dirender mentah di panel
  (ikuti pola escaping panel yang ada).
- Suara dibatasi: hanya pemilik sesi, satu suara per record, dan maks 20
  suara per user per hari agar tidak bisa membanjiri kandidat.
- Kill switch ganda: toggle panel dan env `LEARN_EXAMPLES=off`.

## Rencana tes (tests/test_learn.js)

1. Tokenisasi + skor: pertanyaan mirip memilih contoh yang benar, bahasa
   berbeda tidak pernah terpilih, skor di bawah ambang tidak diinjeksi.
2. Suara: suara ganda dari user yang sama tidak menggandakan hitungan,
   ganti suara memindahkan hitungan, user lain ditolak.
3. Status: flagged tidak pernah lolos injeksi; approved tanpa edit tetap
   anonim (voters dibuang).
4. Batas: blok kandidat tidak pernah melebihi 1500 char dan maks 3 kandidat;
   blok selalu memuat instruksi evaluasi AI (tahap 2) dan label bahwa
   kandidat belum tentu relevan.
5. Persistensi: tulis/baca learn.json, file korup ditolak tanpa reset.

## Fase pengerjaan

- Fase 1 (inti): learn.js + tombol 👍 👎 + kandidat/flagged + seksi panel
  Bank Contoh + injeksi contoh + tes. Estimasi satu sesi bangun.
- Fase 2: alasan 👎 satu ketuk + /kontribusi + pintasan "Tulis versi kamu".
- Fase 3 (opsional, nanti): laporan mingguan pola 👎 ke panel, arsip otomatis
  contoh approved yang tidak pernah terpakai 60 hari.

## Keputusan yang perlu persetujuan user

1. Tombol 👍 👎 menempel di setiap penjelasan (bukan hanya sesekali).
2. Ambang kandidat: satu 👍 saja cukup masuk daftar kandidat (kurasi tetap
   di tangan admin), atau tunggu minimal 2 👍?
3. Alasan 👎 satu ketuk ikut Fase 1 atau tunda ke Fase 2?
4. Batas 3 kandidat / 1500 karakter diterima? (Diubah dari 2/1200 setelah
   tahap evaluasi AI ditambahkan: kandidat boleh lebih longgar karena AI
   yang menyaring akhir.) SUDAH DIPUTUSKAN user 1 Des 2026: pencocokan
   dua tahap, kata kunci menyaring lalu AI mengevaluasi kecocokan.
