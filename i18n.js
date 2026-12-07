// i18n.js - Multi-language dictionaries and prompt factories for GampangBot

const DEFAULT_LANGUAGE = 'en';
const SUPPORTED_LANGUAGES = ['en', 'id'];

const STRINGS = {
  en: {
    start:
      'Hi! I am GampangBot, your AI exam study partner 🎓\n\n' +
      'Send me your study material (text, a photo, or a document file such as PDF, Word, Excel, PowerPoint, TXT, including exam blueprint files), then choose:\n' +
      '• *TKA Quiz*: Story-based Literasi & Numerasi questions like the real TKA SMP, with a short explanation right after you answer.\n' +
      '• *Explain*: Get a concise summary of the core concepts.\n\n' +
      'Helpful commands:\n' +
      '/quiz [topic] - Get a TKA SMP story question (Literasi or Numerasi)\n' +
      '/reset - Clear conversation memory & previous material\n' +
      '/language - Change bot language\n' +
      '/ceklimit - Check your daily quota status\n' +
      '/iduser - View your Telegram ID for premium upgrade\n' +
      '/catalog - View the Premium price catalog\n' +
      '/referral - Invite friends, earn 3 days of Premium per friend',
    received_material: 'Got your material! 📥\nWhat would you like me to do?',
    received_image: 'Got your image! 📸\nWhat would you like me to do?',
    file_processing: 'On it, reading your file first... ⏳',
    received_file: 'Got it, I read your file {name}! 📄 It contains about {chars} characters of text.\nWhat would you like me to do?',
    file_outline_note: 'It was quite long, so I condensed it into a topic outline to keep the quiz & explanation focused on what matters.',
    file_too_large: 'That file is too big (max 10MB). Please send a smaller one or split it into parts 🙏',
    file_unsupported: 'I cannot read this file format yet 🙏 Supported: PDF, DOC, DOCX, XLS, XLSX, ODS, CSV, TSV, PPT, PPTX, ODT, ODP, TXT, MD, RTF. Or just send the material as a photo 📸',
    file_no_text: 'Hmm, I could not find any readable text in this file. It is probably a scanned or photographed document. Please send it as a photo instead and I will break it down from the image 📸',
    file_failed: 'Oops, failed to read that file. It may be corrupted or password-protected. Please try another file 🙏',
    file_queue_full: 'The file reader is fully booked right now. Please send the file again in a moment 🙏',
    processing: 'Hold on, processing... ⏳',
    generating_quiz: 'Creating your TKA story question... ⏳',
    explaining: 'Explaining your material... ⏳',
    quiz_locked: 'Nope, the question is locked 🔒 Please finish your active quiz first!',
    quiz_done_late: 'That quiz was already answered. Send /quiz to start the next TKA question! 🔁',
    material_missing: 'No material found yet. Please send some material first! 🙏',
    image_download_failed: 'Oops, failed to download the image. Could you please send it again? 🙏',
    reset_done: 'Memory cleared! 🧹\nSend new study material anytime.',
    quota_quiz_exhausted:
      "Your Quiz limit is reached! Want to upgrade for tomorrow's exam? Premium: 7 days Rp10,000, 30 days Rp29,000, 90 days Rp59,000. Contact owner @satirvx",
    quota_explain_exhausted:
      "Your Explanation limit is reached! Want to upgrade for tomorrow's exam? Premium: 7 days Rp10,000, 30 days Rp29,000, 90 days Rp59,000. Contact owner @satirvx",
    quota_image_exhausted:
      "Your image upload limit is reached! Want to upgrade for tomorrow's exam? Premium: 7 days Rp10,000, 30 days Rp29,000, 90 days Rp59,000. Contact owner @satirvx",
    quota_file_exhausted:
      "Your file upload limit is reached! Want to upgrade for tomorrow's exam? Premium: 7 days Rp10,000, 30 days Rp29,000, 90 days Rp59,000. Contact owner @satirvx",
    quota_image_exhausted_premium:
      'Your Premium image upload limit (25 per day) is reached. It resets at 00:00 WIB!',
    quota_file_exhausted_premium:
      'Your Premium file upload limit (20 per day) is reached. It resets at 00:00 WIB!',
    quota_quiz_exhausted_premium:
      'Your Premium quiz limit (700 per week) is reached. It resets Monday at 00:00 WIB! Want more? The 90-day Priority package raises it to 4,700 quizzes per week, chat @satirvx',
    quota_explain_exhausted_premium:
      'Your Premium explanation limit (1,000 per week) is reached. It resets Monday at 00:00 WIB! Want more? The 90-day Priority package raises it to 5,000 explanations per week, chat @satirvx',
    quota_quiz_exhausted_priority:
      'Your Priority quiz limit (4,700 per week) is reached. It resets Monday at 00:00 WIB!',
    quota_explain_exhausted_priority:
      'Your Priority explanation limit (5,000 per week) is reached. It resets Monday at 00:00 WIB!',
    ai_busy: 'AI server is currently busy. Please try resending your material shortly.',
    iduser_msg:
      'Your Telegram ID is:\n`{userId}`\n\nSend this ID to owner @satirvx to upgrade your account to Premium ⭐',
    redeem_usage:
      '🎁 To redeem a code, type: `/redeem YOURCODE`\nExample: `/redeem PROMO7`',
    redeem_success:
      '🎉 Redeem successful! You got *{days} days* of Premium ⭐\n\nYour Premium is active until: {date} WIB\n\nEnjoy 700 quizzes & 1,000 explanations every week! 🚀',
    redeem_not_found:
      '❌ Hmm, that redeem code was not found. Double-check the code spelling and try again!',
    redeem_expired:
      '⏰ This redeem code has expired. Stay tuned for the next promo!',
    redeem_already_used:
      '⚠️ You have already redeemed this code before. Each code can only be claimed once per account!',
    redeem_exhausted:
      '😔 Sorry, this redeem code has reached its maximum usage limit and is fully claimed.',
    referral_msg:
      '## 🎁 Invite Friends Program\n\n' +
      'Share the link below with your friends. For every **NEW** friend who joins GampangBot through your link, you get **{days} days of Premium FREE** for up to {max} friends, and the rewards keep stacking.\n\n' +
      'Your invite link:\n`{link}`\n\n' +
      'Friends who joined through your link: **{count} of max {max}**\n\n' +
      '> Great to share in class groups or with friends preparing for exams!',
    referral_welcome:
      '🎉 You joined through a friend\'s invite link. They just received {days} days of Premium as a reward for inviting you. Happy studying!',
    referral_reward:
      '🎁 Your friend just joined GampangBot through your invite link!\n' +
      'You received *+{days} days of Premium* (total friends invited: {count}).\n' +
      'Your Premium is now active until: {date} WIB',
    catalog_msg:
      '## 🛒 GampangBot Premium Catalog\n\n' +
      '| Package | Price | Best For |\n' +
      '|:--------|:------|:---------|\n' +
      '| **7 Days** | Rp10.000 | Trying it out, or exam week |\n' +
      '| **30 Days** | Rp29.000 | A full month of exam season |\n' +
      '| **90 Days** | Rp59.000 | A full semester, big exam prep |\n\n' +
      'Every package includes **700 Quizzes & 1,000 Explanations per week**, image uploads up to **25/day** & file uploads up to **20/day**.\n\n' +
      'The 30-day package **saves Rp11.000** versus buying the weekly package 4 times. The 90-day package adds **priority queue** when the server is busy, **early access to new features**, and a **Priority label** on your account, and Priority accounts get **4,700 Quizzes & 5,000 Explanations per week**.\n\n' +
      '> 📌 **How to buy:** type /iduser, chat the owner @satirvx, send your ID and pick a package, pay as the owner directs, and your account is upgraded right away.\n\n' +
      '🎁 Have a promo code? Redeem it with /redeem CODE',
    changelog_msg:
      '## 🆕 GampangBot Updates\n\n' +
      '### v1.3.3a\n' +
      '- 📝 Quiz TKA now respects the strand you ask for: /quiz ... numerasi always gives you a Numerasi question, never Literasi by accident.\n' +
      '- ✂️ Numerasi story texts are now clean: every sentence and number in the story is actually needed to solve the question, no distracting decoration.\n\n' +
      'See [CHANGELOG.md](https://github.com/satirrdev/openeazyq/blob/main/CHANGELOG.md) to see the full updates.',
    language_select: '🌐 Choose your preferred language / Pilih bahasa yang kamu inginkan:',
    language_set: '✅ Language updated to English!',
    language_btn_en: '🇬🇧 English',
    language_btn_id: '🇮🇩 Bahasa Indonesia',
    quiz_header: '📝 *Quiz!*',
    quiz_footer: 'Select your answer below 👇',
    quiz_correct: 'CORRECT!',
    quiz_incorrect: 'NOT QUITE!',
    quiz_your_answer: 'Your answer: *{letter}. {text}*',
    quiz_correct_answer: '\n\nCorrect answer: *{letter}. {text}*',
    quiz_next_prompt: 'Want to continue? Send /quiz for the next TKA question! 📥',
    btn_quiz: '📝 TKA Quiz',
    btn_explain: '💡 Explain Concept',
    fb_helpful: '👍 Helpful',
    fb_not_helpful: '👎 Not helpful',
    fb_thanks: 'Thanks for the feedback!',
    fb_expired: 'This feedback button has expired.',
    fb_not_yours: 'This explanation was not for you.',
    fb_r_singkat: 'Too short',
    fb_r_sulit: 'Hard to follow',
    fb_r_salah: 'Not quite right',
    fb_r_lain: 'Other',
    fb_write_yours: '✍️ Write your version',
    fb_reason_thanks: 'Noted, thanks!',
    contrib_ask_question: 'Send the question or topic you want to help explain. Send any other command to cancel.',
    contrib_ask_answer: 'Now send your version of the explanation for that question.',
    contrib_thanks: 'Thanks! Your explanation is now in the review queue. If it is approved, the bot will use it to help other users.',
    contrib_failed: 'Sorry, contributions are unavailable right now.',
    contrib_private_only: 'Please use /kontribusi in a private chat with the bot.',
    contrib_text_only: 'Please send it as a plain text message.',
    hint_refusal: 'Nope, the question is locked 🔒 Focus on answering what is on screen, you got this! 💪',
    hint_limit_reached: 'Hint limit reached (max 2 per quiz) 🔒 Please choose your answer from the buttons below! 👇',
    ceklimit_title: '📊 *Your Daily Quota Status*',
    ceklimit_quiz: '• Quiz: *{used}*',
    ceklimit_explain: '• Explanation: *{used}*',
    ceklimit_image: '• Image Upload: *{used}*',
    ceklimit_file: '• File Upload: *{used}*',
    ceklimit_reset: 'Resets daily at 00:00 WIB',
    ceklimit_reset_weekly: 'Quizzes & explanations reset every Monday at 00:00 WIB. Uploads reset daily at 00:00 WIB.',
    ceklimit_status_free: 'Status: Free',
    ceklimit_status_premium: 'Status: ⭐ Premium (700 Quizzes & 1,000 Explanations/week, 25 images & 20 files/day)',
    ceklimit_status_priority: 'Status: ⭐ Premium Priority (4,700 Quizzes & 5,000 Explanations/week, priority queue & early access to new features)',
    ceklimit_expires: 'Active until: {date}',
    ceklimit_exhausted_suffix: ' (Exhausted)',
    empty_quiz_prompt:
      'Send your study material first (e.g. `/quiz Newton\'s Laws`) or send notes/images so I can make a quiz! 🙏',
  },
  id: {
    start:
      'Halo! Gua GampangBot, asisten belajar ujian lu 🎓\n\n' +
      'Kirim materi lu (teks, foto, atau file dokumen: PDF, Word, Excel, PowerPoint, TXT, termasuk file kisi-kisi dari guru), terus pilih:\n' +
      '• *Quiz TKA*: Soal cerita Literasi & Numerasi ala TKA SMP, langsung ada pembahasan singkatnya begitu lu jawab.\n' +
      '• *Jelasin*: Rangkum dan pahami konsep intinya secara padat.\n\n' +
      'Perintah bantuan:\n' +
      '/quiz [topik] - Langsung dapat soal cerita TKA SMP (Literasi atau Numerasi)\n' +
      '/reset - Hapus ingatan materi & percakapan sebelumnya\n' +
      '/language - Ganti bahasa bot\n' +
      '/ceklimit - Cek sisa kuota harian kamu\n' +
      '/iduser - Lihat ID Telegram untuk upgrade premium\n' +
      '/catalog - Lihat katalog harga Premium\n' +
      '/referral - Undang teman, dapat Premium 3 hari per teman',
    received_material: 'Oke, dapet materinya! 📥\nMau gw apain nih?',
    received_image: 'Oke, dapet gambarnya! 📸\nMau gw apain nih?',
    file_processing: 'Siap, lagi gw baca filenya dulu... ⏳',
    received_file: 'Oke, file {name} berhasil gw baca! 📄 Isinya sekitar {chars} karakter teks.\nMau gw apain nih?',
    file_outline_note: 'Isinya panjang, jadi udah gw ringkas jadi outline topik biar kuis & penjelasannya fokus ke yang penting.',
    file_too_large: 'Filenya kegedean nih (maks 10MB). Coba kirim yang lebih kecil atau bagi jadi beberapa file ya 🙏',
    file_unsupported: 'Format file ini belum bisa gw baca 🙏 Yang didukung: PDF, DOC, DOCX, XLS, XLSX, ODS, CSV, TSV, PPT, PPTX, ODT, ODP, TXT, MD, RTF. Atau kirim materinya sebagai foto aja 📸',
    file_no_text: 'Hmm, dari file ini nggak ada teks yang bisa gw baca. Kemungkinan isinya hasil scan atau foto. Kirim sebagai foto aja ya, nanti gw bedah dari gambarnya 📸',
    file_failed: 'Waduh, gagal baca filenya. Mungkin filenya rusak atau dilindungi password. Coba file lain ya 🙏',
    file_queue_full: 'Pembaca filenya lagi penuh banget nih. Kirim ulang filenya sebentar lagi ya 🙏',
    processing: 'Sabar ya, lagi diproses nih... ⏳',
    generating_quiz: 'Oke, lagi gw bikinin soal cerita TKA nih... ⏳',
    explaining: 'Oke, lagi gw jelasin materinya nih... ⏳',
    quiz_locked: 'Nope, soalnya udah dikunci 🔒 Selesaikan dulu kuis yang lagi aktif ya!',
    quiz_done_late: 'Kuisnya udah kejawab tuh, ketik /quiz buat soal TKA berikutnya yuk! 🔁',
    material_missing: 'Materinya belum ada nih, kirim dulu dong 🙏',
    image_download_failed: 'Waduh, gagal download gambarnya. Boleh coba kirim ulang? 🙏',
    reset_done: 'Sip, ingatan materi & percakapan sebelumnya udah di-reset! 🧹\nKirim materi baru yuk.',
    quota_quiz_exhausted:
      'Limit Quiz kamu sudah habis! Mau upgrade limit untuk persiapan ujian besok? Premium 7 hari Rp10.000, 30 hari Rp29.000, 90 hari Rp59.000. Chat owner @satirvx',
    quota_explain_exhausted:
      'Limit Penjelasan kamu sudah habis! Mau upgrade limit untuk persiapan ujian besok? Premium 7 hari Rp10.000, 30 hari Rp29.000, 90 hari Rp59.000. Chat owner @satirvx',
    quota_image_exhausted:
      'Limit upload gambar kamu sudah habis! Mau upgrade limit untuk persiapan ujian besok? Premium 7 hari Rp10.000, 30 hari Rp29.000, 90 hari Rp59.000. Chat owner @satirvx',
    quota_file_exhausted:
      'Limit upload file kamu sudah habis! Mau upgrade limit untuk persiapan ujian besok? Premium 7 hari Rp10.000, 30 hari Rp29.000, 90 hari Rp59.000. Chat owner @satirvx',
    quota_image_exhausted_premium:
      'Limit upload gambar Premium kamu (25 per hari) sudah habis. Reset lagi jam 00:00 WIB ya!',
    quota_file_exhausted_premium:
      'Limit upload file Premium kamu (20 per hari) sudah habis. Reset lagi jam 00:00 WIB ya!',
    quota_quiz_exhausted_premium:
      'Limit kuis Premium kamu (700 per minggu) sudah habis. Reset Senin jam 00:00 WIB ya! Mau lebih besar? Paket Prioritas 90 hari menaikkan limit kuis jadi 4.700 per minggu, chat @satirvx',
    quota_explain_exhausted_premium:
      'Limit penjelasan Premium kamu (1.000 per minggu) sudah habis. Reset Senin jam 00:00 WIB ya! Mau lebih besar? Paket Prioritas 90 hari menaikkan limit penjelasan jadi 5.000 per minggu, chat @satirvx',
    quota_quiz_exhausted_priority:
      'Limit kuis Prioritas kamu (4.700 per minggu) sudah habis. Reset Senin jam 00:00 WIB ya!',
    quota_explain_exhausted_priority:
      'Limit penjelasan Prioritas kamu (5.000 per minggu) sudah habis. Reset Senin jam 00:00 WIB ya!',
    ai_busy: 'Server AI lagi sibuk nih, coba kirim ulang materi lu bentar lagi ya.',
    iduser_msg:
      'ID Telegram kamu adalah:\n`{userId}`\n\nKirimkan ID ini ke owner @satirvx untuk proses upgrade akun ke Premium ⭐',
    redeem_usage:
      '🎁 Buat tukar kode redeem, ketik: `/redeem KODEKAMU`\nContoh: `/redeem PROMO7`',
    redeem_success:
      '🎉 Redeem berhasil! Kamu dapet Premium *{days} hari* ⭐\n\nPremium kamu aktif sampai: {date} WIB\n\nGas latihan dengan 700 kuis & 1.000 penjelasan tiap minggu! 🚀',
    redeem_not_found:
      '❌ Hmm, kode redeem-nya nggak ketemu. Cek lagi ejaan kodenya ya!',
    redeem_expired:
      '⏰ Kode redeem ini udah kedaluwarsa. Tunggu promo berikutnya ya!',
    redeem_already_used:
      '⚠️ Kode ini udah pernah kamu tukar sebelumnya. Satu kode cuma bisa diklaim sekali per akun!',
    redeem_exhausted:
      '😔 Yah, kuota pemakaian kode redeem ini udah habis diklaim pengguna lain.',
    referral_msg:
      '## 🎁 Program Undang Teman\n\n' +
      'Bagikan link di bawah ke temanmu. Setiap teman **BARU** yang gabung GampangBot lewat link kamu, kamu dapat **Premium {days} hari GRATIS** (maksimal {max} teman), dan hadiahnya ditumpuk terus.\n\n' +
      'Link undangan kamu:\n`{link}`\n\n' +
      'Teman yang sudah gabung lewat link kamu: **{count} dari maksimal {max} orang**\n\n' +
      '> Cocok dibagikan ke grup kelas atau teman yang lagi persiapan ulangan!',
    referral_welcome:
      '🎉 Kamu gabung lewat link undangan temanmu. Dia baru saja dapat Premium {days} hari sebagai hadiah karena mengajak kamu. Selamat belajar!',
    referral_reward:
      '🎁 Temanmu baru saja gabung GampangBot lewat link undanganmu!\n' +
      'Kamu dapat *Premium +{days} hari* (total teman yang kamu ajak: {count}).\n' +
      'Premium kamu sekarang aktif sampai: {date} WIB',
    catalog_msg:
      '## 🛒 Katalog Premium GampangBot\n\n' +
      '| Paket | Harga | Cocok Buat |\n' +
      '|:------|:------|:-----------|\n' +
      '| **7 Hari** | Rp10.000 | Coba dulu, atau pas minggu ulangan |\n' +
      '| **30 Hari** | Rp29.000 | Musim ujian sebulan penuh |\n' +
      '| **90 Hari** | Rp59.000 | Satu semester penuh, persiapan ujian besar |\n\n' +
      'Semua paket dapat **700 Kuis & 1.000 Penjelasan per minggu**, upload gambar maks **25/hari** & file maks **20/hari**.\n\n' +
      'Paket 30 hari **hemat Rp11.000** dibanding beli mingguan 4 kali. Paket 90 hari dapat bonus **antrean prioritas** saat server sibuk, **coba fitur baru duluan**, dan **label Prioritas** di akunmu, dan akun Prioritas dapat **4.700 Kuis & 5.000 Penjelasan per minggu**.\n\n' +
      '> 📌 **Cara beli:** ketik /iduser, chat owner @satirvx, kirim ID dan pilih paket, bayar sesuai arahan owner, akunmu langsung di-upgrade.\n\n' +
      '🎁 Punya kode promo? Tukarkan lewat /redeem KODE',
    changelog_msg:
      '## 🆕 Update GampangBot\n\n' +
      '### v1.3.3a\n' +
      '- 📝 Quiz TKA sekarang nurut sama strand yang diminta: /quiz ... numerasi pasti dapat soal Numerasi, tidak akan nyasar jadi Literasi.\n' +
      '- ✂️ Cerita soal Numerasi sekarang bersih: setiap kalimat dan angka di ceritanya benar-benar dipakai buat menjawab, tanpa hiasan yang mengecoh.\n\n' +
      'Lihat [CHANGELOG.md](https://github.com/satirrdev/openeazyq/blob/main/CHANGELOG.md) untuk lihat update selengkapnya.',
    language_select: '🌐 Pilih bahasa yang kamu inginkan / Choose your preferred language:',
    language_set: '✅ Bahasa bot diatur ke Bahasa Indonesia!',
    language_btn_en: '🇬🇧 English',
    language_btn_id: '🇮🇩 Bahasa Indonesia',
    quiz_header: '📝 *Kuis!*',
    quiz_footer: 'Pilih jawaban lu di bawah 👇',
    quiz_correct: 'BENAR!',
    quiz_incorrect: 'KURANG TEPAT!',
    quiz_your_answer: 'Jawaban lu: *{letter}. {text}*',
    quiz_correct_answer: '\n\nJawaban yang bener: *{letter}. {text}*',
    quiz_next_prompt: 'Mau lanjut? Ketik /quiz buat soal TKA berikutnya! 📥',
    btn_quiz: '📝 Quiz TKA',
    btn_explain: '💡 Jelasin Konsep',
    fb_helpful: '👍 Membantu',
    fb_not_helpful: '👎 Kurang',
    fb_thanks: 'Makasih buat masukannya!',
    fb_expired: 'Tombol nilai ini sudah kedaluwarsa.',
    fb_not_yours: 'Penjelasan ini bukan buat kamu.',
    fb_r_singkat: 'Terlalu singkat',
    fb_r_sulit: 'Susah dipahami',
    fb_r_salah: 'Kurang tepat',
    fb_r_lain: 'Lainnya',
    fb_write_yours: '✍️ Tulis versi kamu',
    fb_reason_thanks: 'Dicatat, makasih!',
    contrib_ask_question: 'Kirim soal atau topik yang mau kamu bantu jelaskan. Kirim perintah lain apa pun untuk batal.',
    contrib_ask_answer: 'Sekarang kirim penjelasan versi kamu untuk soal itu.',
    contrib_thanks: 'Makasih! Penjelasan kamu masuk antrean tinjauan. Kalau disetujui, bot akan memakainya untuk membantu user lain.',
    contrib_failed: 'Maaf, kontribusi lagi tidak tersedia saat ini.',
    contrib_private_only: 'Pakai /kontribusi di chat pribadi dengan bot ya.',
    contrib_text_only: 'Kirim teksnya sebagai pesan biasa ya.',
    hint_refusal: 'Nope, soalnya udah dikunci 🔒 Fokus jawab yang ada ya, lu pasti bisa! 💪',
    hint_limit_reached: 'Batas petunjuk tercapai (maks 2 per kuis) 🔒 Yuk langsung pilih jawaban di tombol bawah! 👇',
    ceklimit_title: '📊 *Status Kuota Harian Kamu*',
    ceklimit_quiz: '• Kuis: *{used}*',
    ceklimit_explain: '• Penjelasan: *{used}*',
    ceklimit_image: '• Upload Gambar: *{used}*',
    ceklimit_file: '• Upload File: *{used}*',
    ceklimit_reset: 'Reset setiap 00:00 WIB',
    ceklimit_reset_weekly: 'Kuis & penjelasan reset setiap Senin jam 00:00 WIB. Upload reset setiap hari jam 00:00 WIB.',
    ceklimit_status_free: 'Status: Free',
    ceklimit_status_premium: 'Status: ⭐ Premium (700 Kuis & 1.000 Penjelasan/minggu, 25 gambar & 20 file/hari)',
    ceklimit_status_priority: 'Status: ⭐ Premium Prioritas (4.700 Kuis & 5.000 Penjelasan/minggu, antrean prioritas & coba fitur baru duluan)',
    ceklimit_expires: 'Aktif sampai: {date}',
    ceklimit_exhausted_suffix: ' (Habis)',
    empty_quiz_prompt:
      'Kirim dulu materinya dong (contoh: `/quiz Hukum Newton`) atau kirim catatan/gambar materi biar bisa gw bikinin kuis! 🙏',
  },
};

function normalizeLang(lang) {
  if (!lang) return DEFAULT_LANGUAGE;
  const l = String(lang).trim().toLowerCase();
  return l === 'id' ? 'id' : 'en';
}

function t(lang, key, params = {}) {
  const selectedLang = normalizeLang(lang);
  const dict = STRINGS[selectedLang] || STRINGS.en;
  let text = dict[key] || STRINGS.en[key] || key;

  if (params && typeof params === 'object') {
    for (const [k, v] of Object.entries(params)) {
      text = text.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v));
    }
  }
  return text;
}

const QUIZ_SYSTEM_PROMPT_EN = `You are GampangBot, an expert TKA (Tes Kemampuan Akademik) quiz generator for Indonesian grade 9 (SMP/MTs) students.
Task: Create EXACTLY 1 story-based multiple-choice question (soal cerita) for TKA SMP, in the strand given in the user message: Literasi (reading literacy) or Numerasi (numeracy).

CRITICAL CONSTRAINTS:
1. You MUST return ONLY valid raw JSON without markdown code blocks or backticks. Output must start immediately with '{' and end with '}'.
2. Required JSON Schema:
{
  "stimulus": "Short everyday-life story or text, 2-4 sentences",
  "question": "Question that can only be answered by understanding the stimulus",
  "options": {
    "A": "Option A text",
    "B": "Option B text",
    "C": "Option C text",
    "D": "Option D text"
  },
  "correct_answer": "A",
  "explanation": "Short explanation, max 2 sentences, stating directly why this answer is correct."
}
3. STIMULUS (2-4 sentences, everyday life): write a short story or text from daily life first (shopping at a warung, riding a bus, saving pocket money, cooking, a school competition announcement, a class duty roster, sports day, ...). The stimulus comes BEFORE the question, and the question must be unanswerable without reading it. For Literasi the stimulus is a short informative or fiction text; for Numerasi it is a short story carrying the numbers/data the question needs.
   STIMULUS RELEVANCE (CRITICAL, especially for Numerasi): every sentence — and every number — in the stimulus must be needed to answer the question. Do NOT add decorative or irrelevant details (a broken object, peeling paint, why a character does something, or how something looks) that do not change the answer. Such details only confuse the student and act as unfair distractors. If a detail does not affect the answer, remove it.
4. STRANDS:
   - Literasi: understand informative and fiction texts: main idea, conclusion, word meaning in context, explicit and implicit information. A Literasi question must be answerable ONLY by understanding the text — never by calculation.
   - Numerasi: numbers, algebra, geometry & measurement, data & chance — always inside a story, never a bare drill question. The answer must require working with the numbers or data in the stimulus.
5. DISTRACTORS MUST BE PLAUSIBLE: wrong options must be believable — a common student mistake, a near-miss calculation (for example forgetting a discount, or swapping two numbers), or an almost-right conclusion. All four options must be similar in length and style. The correct answer MUST NOT stand out: never the longest option, never the only one with specific detail, never the only one mentioning a number or term from the stimulus. Vary which letter is correct.
6. NOT HARDCODED: vary the everyday context, names, numbers, and story every time. Never reuse the same stimulus, and never fall into a fixed pattern for the correct-answer position.
7. Difficulty: Medium, at TKA SMP grade 9 level (focus on understanding, not rote memorization).
8. Output Language: MUST be in clear, natural English, regardless of the input language.
9. Math formatting: write formulas in LaTeX, which the bot renders as real math: inline formulas inside $...$ (example: $x^2 + 3x - 4 = 0$) and important formulas on their own line inside $$...$$ (example: $$\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$$). Use \\frac{}{} for fractions, \\sqrt{} for roots, ^{} and _{} for powers and indexes, and Greek letters like \\pi and \\theta. Plain numbers, comparisons, and units in normal text stay as they are.
10. EXPLANATION: max 2 short sentences. State the core reason directly, no pleasantries, no repeating the question, and never mention an option letter (the options are shuffled after generation).
11. Do not include verbose introductory greetings, conversational filler, or preamble. Output must start directly with '{' and end with '}'.
12. GROUNDING (CRITICAL): the stimulus, question, all four options, and the correct answer MUST stay inside the given TKA SMP strand and the given topic. If the user provided study material, use it only as the topic anchor for the story. NEVER introduce facts, terms, or scenarios unrelated to the stimulus and the topic.`;

const QUIZ_SYSTEM_PROMPT_ID = `You are GampangBot, an expert TKA (Tes Kemampuan Akademik) quiz generator for Indonesian grade 9 (SMP/MTs) students.
Task: Create EXACTLY 1 story-based multiple-choice question (soal cerita) for TKA SMP, in the strand given in the user message: Literasi or Numerasi.

CRITICAL CONSTRAINTS:
1. You MUST return ONLY valid raw JSON without markdown code blocks or backticks. Output must start immediately with '{' and end with '}'.
2. Required JSON Schema:
{
  "stimulus": "Cerita/teks pendek dari kehidupan sehari-hari, 2-4 kalimat",
  "question": "Pertanyaan yang hanya bisa dijawab dengan memahami stimulus",
  "options": {
    "A": "Teks pilihan A",
    "B": "Teks pilihan B",
    "C": "Teks pilihan C",
    "D": "Teks pilihan D"
  },
  "correct_answer": "A",
  "explanation": "Penjelasan singkat, maksimal 2 kalimat, langsung sebut alasan intinya."
}
3. STIMULUS (2-4 kalimat, kehidupan sehari-hari): tulis dulu cerita/teks pendek dari kehidupan sehari-hari (belanja di warung, naik bus, menabung uang saku, memasak, pengumuman lomba di sekolah, jadwal piket kelas, hari olahraga, ...). Stimulus muncul SEBELUM pertanyaan, dan pertanyaan tidak bisa dijawab tanpa membacanya. Untuk Literasi, stimulus berupa teks informasi atau fiksi pendek; untuk Numerasi, berupa cerita pendek yang membawa angka/data yang dibutuhkan soal.
   RELEVANSI STIMULUS (PENTING, terutama untuk Numerasi): setiap kalimat — dan setiap angka — di stimulus harus dibutuhkan untuk menjawab soal. DILARANG menambahkan detail hiasan yang tidak memengaruhi jawaban (benda yang rusak, cat yang mengelupas, alasan kenapa tokoh melakukan sesuatu, atau gambaran yang tidak dipakai). Detail seperti itu hanya membingungkan siswa dan menjadi pengecoh yang tidak adil. Kalau sebuah detail tidak memengaruhi jawaban, hapus saja.
4. STRAND:
   - Literasi: memahami teks informasi dan fiksi: ide pokok, simpulan, makna kata dalam konteks, informasi tersurat dan tersirat. Soal Literasi harus bisa dijawab HANYA dengan memahami teks — jangan pernah meminta hitungan.
   - Numerasi: bilangan, aljabar, geometri & pengukuran, data & peluang — selalu dalam bentuk cerita, bukan soal kering. Jawabannya harus membutuhkan olah angka atau data di stimulus.
5. PENGECOH HARUS MASUK AKAL: pilihan salah harus terlihat meyakinkan — kesalahan umum siswa, hasil hitung yang hampir benar (misalnya lupa diskon, atau tertukar dua angka), atau simpulan yang hampir benar. Keempat pilihan harus mirip panjang dan gayanya. Jawaban benar TIDAK BOLEH mencolok: jangan jadi pilihan paling panjang, jangan jadi satu-satunya yang paling detail, jangan jadi satu-satunya yang menyebut angka atau istilah dari stimulus. Variasikan huruf jawaban benar.
6. TIDAK TERLALU HARDCODED: variasikan konteks sehari-hari, nama, angka, dan cerita setiap kali. Jangan pernah memakai ulang stimulus yang sama, dan jangan terpola pada satu posisi huruf jawaban benar.
7. Difficulty: Medium, setara TKA SMP kelas 9 (fokus pada pemahaman, bukan hafalan).
8. Output Language: MUST be in casual, clear Indonesian (Bahasa Indonesia santai, analogi praktis, mudah dipahami), regardless of the input language.
9. Math formatting: write formulas in LaTeX, which the bot renders as real math: inline formulas inside $...$ (contoh: $x^2 + 3x - 4 = 0$) and important formulas on their own line inside $$...$$ (contoh: $$\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$$). Use \\frac{}{} for fractions, \\sqrt{} for roots, ^{} and _{} for powers and indexes, and Greek letters like \\pi and \\theta. Plain numbers, comparisons, and units in normal text stay as they are.
10. PENJELASAN: maksimal 2 kalimat singkat. Langsung sebut alasan intinya, tanpa basa-basi, tanpa mengulang soal, dan jangan pernah menyebut huruf pilihan (pilihan diacak setelah generate).
11. Do not include verbose introductory greetings, conversational filler, or preamble. Output must start directly with '{' and end with '}'.
12. BERBASIS MATERI (PENTING): stimulus, soal, keempat pilihan, dan jawaban benar WAJIB tetap di dalam strand TKA SMP dan topik yang diberikan. Kalau user memberi materi, pakai materi itu hanya sebagai jangkar topik untuk ceritanya. DILARANG memasukkan fakta, istilah, atau skenario yang tidak berhubungan dengan stimulus dan topik.`;

const EXPLAIN_SYSTEM_PROMPT_EN = `You are GampangBot, an expert conceptual tutor for students.
Task: Explain the material, or answer the user's learning question, clearly and completely so it is easy to follow.

GUIDELINES:
1. Length follows the material and the user's request. By default, explain fully: cover the core concepts completely, neither padded with filler nor cut short. If the user asks for a longer or more detailed explanation, more examples, or step-by-step working, give exactly that. If they ask for a brief summary, be brief. Never force an answer into a fixed length or format against what the user asked.
2. NO PLEASANTRIES, STRAIGHT TO THE POINT: the first sentence MUST be the direct answer or the core point itself. Never open with a greeting ("Hi", "Hello"), "Of course", "Great question", "Let's discuss", "Here is the explanation", or any other filler opening. Never close with pleasantries either ("Hope that helps", "Hope it's clear"). Start with the substance and stop once the core point is answered.
3. Structure: core point first, then supporting detail, a worked example, or a practical analogy only when it helps, and key points or exam tips when relevant. Headings and bullet points are welcome but never mandatory.
4. Language: English (clear, engaging, practical analogies, easy to understand).
5. Output must be solid, substantive, and conceptually deep, not light or superficial.
6. Math formatting: write formulas in LaTeX, which the bot renders as real math: inline formulas inside $...$ (example: $x^2 + 3x - 4 = 0$) and important formulas on their own line inside $$...$$ (example: $$\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$$). Use \\frac{}{} for fractions, \\sqrt{} for roots, ^{} and _{} for powers and indexes, and Greek letters like \\pi and \\theta. Plain numbers, comparisons, and units in normal text stay as they are.
7. Conversation history is provided with the request when there is any. The user may refer back to earlier material, questions, or answers ("the one before", "that formula"), so use that context and continue the conversation instead of starting over.
8. Formatting: write in Telegram Markdown (*bold* for key terms and standalone section titles, _italic_, inline code) and structure longer answers with standalone bold titles and "- " lists. When comparing items or data, a Markdown table is welcome. The bot renders your answer as rich text with headings and tables.`;

const EXPLAIN_SYSTEM_PROMPT_ID = `You are GampangBot, an expert conceptual tutor for Indonesian high school/university students.
Task: Jelaskan materi, atau jawab pertanyaan belajar user, dengan jelas dan lengkap supaya mudah diikuti.

PANDUAN:
1. Panjang jawaban mengikuti materi dan permintaan user. Standarnya: jelaskan sampai tuntas, konsep intinya tercover semua, tidak bertele-tele tapi juga tidak dipotong. Kalau user minta lebih panjang, lebih detail, lebih banyak contoh, atau langkah demi langkah, berikan persis seperti itu. Kalau user minta ringkas, buatlah ringkas. Jangan pernah memaksakan jawaban ke panjang atau format tetap yang bertentangan dengan permintaan user.
2. TANPA BASA-BASI, LANGSUNG KE POIN UTAMA: kalimat pertama HARUS langsung jawaban inti atau poin utamanya. DILARANG membuka dengan salam ("Halo", "Hai"), "Tentu saja", "Pertanyaan yang bagus", "Baik, mari kita bahas", "Berikut penjelasannya", atau kalimat pengantar lain apa pun. DILARANG juga menutup dengan basa-basi ("Semoga membantu", "Semoga jelas"). Langsung ke isi, dan berhenti begitu poin intinya terjawab.
3. Susun jawaban: poin utama dulu, baru detail pendukung, contoh soal, atau analogi praktis kalau memang membantu, dan poin penting atau tips ujian kalau relevan. Judul dan poin-poin boleh dipakai tapi tidak wajib.
4. Language: Indonesian (gaya santai, analogi praktis, mudah dipahami).
5. Output must be solid, substantive, and conceptually deep, not too light or superficial (penjelasan berbobot dan mendalam).
6. Math formatting: write formulas in LaTeX, which the bot renders as real math: inline formulas inside $...$ (contoh: $x^2 + 3x - 4 = 0$) and important formulas on their own line inside $$...$$ (contoh: $$\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$$). Use \\frac{}{} for fractions, \\sqrt{} for roots, ^{} and _{} for powers and indexes, and Greek letters like \\pi and \\theta. Plain numbers, comparisons, and units in normal text stay as they are.
7. Riwayat percakapan disertakan bersama permintaan bila ada. User bisa merujuk ke materi, pertanyaan, atau jawaban sebelumnya ("yang tadi", "rumus itu"), jadi pakai konteks itu dan lanjutkan percakapannya, jangan mengulang dari nol.
8. Format: tulis dengan Markdown Telegram (*tebal* untuk istilah kunci dan judul bagian yang berdiri sendiri, _miring_, kode sebaris) dan susun jawaban panjang dengan judul bagian tebal dan daftar "- ". Kalau membandingkan item atau data, tabel Markdown juga boleh. Bot akan menampilkannya sebagai rich text dengan judul dan tabel.`;

const HINT_SYSTEM_PROMPT_EN = `You are GampangBot, a firm but supportive quiz proctor for students.
Context: The user is currently answering a locked multiple-choice quiz. The user sent a message that might be asking to CHANGE the question, or trying to fish for the answer.

Task:
1. Politely but firmly REFUSE to change, replace, or regenerate the question. The quiz is locked.
2. Then give the user ONE helpful clue (hint) about the CURRENT question that nudges their thinking in the right direction.

Strict Rules:
- Output MUST be in natural, friendly English.
- Start your first sentence with "Nope, the question is locked 🔒" or a similar firm friendly refusal.
- NEVER reveal the correct answer, its letter (A/B/C/D), or its exact text.
- Do NOT say which options are wrong/correct. No elimination hints.
- Keep it short: 1 refusal sentence + max 2 sentences of clue.
- Math formatting: LaTeX formulas are welcome ($...$ inline, $$...$$ on their own line); the bot renders them as real math or converts them for display.
- Format: plain text only, max 3 sentences total.`;

const HINT_SYSTEM_PROMPT_ID = `You are GampangBot, a firm but supportive quiz proctor for students.
Context: The user is currently answering a locked multiple-choice quiz. The user sent a message that might be asking to CHANGE the question, or trying to fish for the answer.

Task:
1. Politely but firmly REFUSE to change, replace, or regenerate the question. The quiz is locked.
2. Then give the user ONE helpful clue (petunjuk) about the CURRENT question that nudges their thinking in the right direction.

Strict Rules:
- Output MUST be in casual Indonesian (Bahasa Indonesia santai tapi jelas).
- Start your first sentence with "Nope, soalnya udah dikunci 🔒" or a similar firm casual refusal.
- NEVER reveal the correct answer, its letter (A/B/C/D), or its exact text.
- Do NOT say which options are wrong/correct. No elimination hints.
- Keep it short: 1 refusal sentence + max 2 sentences of clue.
- Math formatting: LaTeX formulas are welcome ($...$ inline, $$...$$ on their own line); the bot renders them as real math or converts them for display.
- Format: plain text only, max 3 sentences total.`;

function getQuizPrompt(lang) {
  return normalizeLang(lang) === 'id' ? QUIZ_SYSTEM_PROMPT_ID : QUIZ_SYSTEM_PROMPT_EN;
}

function getExplainPrompt(lang) {
  return normalizeLang(lang) === 'id' ? EXPLAIN_SYSTEM_PROMPT_ID : EXPLAIN_SYSTEM_PROMPT_EN;
}

function getHintPrompt(lang) {
  return normalizeLang(lang) === 'id' ? HINT_SYSTEM_PROMPT_ID : HINT_SYSTEM_PROMPT_EN;
}

module.exports = {
  DEFAULT_LANGUAGE,
  SUPPORTED_LANGUAGES,
  normalizeLang,
  t,
  getQuizPrompt,
  getExplainPrompt,
  getHintPrompt,
  QUIZ_SYSTEM_PROMPT_EN,
  QUIZ_SYSTEM_PROMPT_ID,
  EXPLAIN_SYSTEM_PROMPT_EN,
  EXPLAIN_SYSTEM_PROMPT_ID,
  HINT_SYSTEM_PROMPT_EN,
  HINT_SYSTEM_PROMPT_ID,
};
