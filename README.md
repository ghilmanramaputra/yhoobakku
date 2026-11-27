# Yahoo! Auctions watcher: Tamiya Buck Blader

Memantau Yahoo! Auctions Jepang untuk listing Tamiya Buck Blader (バックブレーダー) dan mengirim notifikasi ke aplikasi [ntfy](https://ntfy.sh), dengan harga dalam rupiah (kurs jual bank notes BCA).

| Notifikasi | Kapan |
|---|---|
| **BARU** | Ada listing baru (lelang atau harga tetap) yang lolos filter judul. Berisi harga saat ini, jumlah bid, harga beli langsung, waktu tutup (WIB), dan label era `[1997 / 19303]`, `[2020 / 95532]`, atau `[belum jelas]`. |
| **SEGERA TUTUP** | Lelang yang tutup dalam `endingSoonMinutes` menit (default 120), sekali per lelang. |

## Cara kerja

- `check.mjs` (Node 22, tanpa dependency) berjalan di GitHub Actions lewat `.github/workflows/yahoo-watch.yml`, dan bisa juga dijalankan di PC (`Start.bat`, atau `StartHidden.vbs` di latar belakang).
- PC dan GitHub berbagi `state.json` di repo ini, jadi satu listing hanya dikirim sekali.
- Topic ntfy disimpan sebagai secret `NTFY_TOPIC` (GitHub) dan di `local.json` (PC, tidak di-commit).

## Pengaturan

Kata kunci, filter judul, dan jendela "segera tutup" ada di `config.json`.

```powershell
node check.mjs --dry          # lihat listing mana yang lolos filter, tanpa kirim apa pun
node check.mjs --test-phone   # kirim satu notifikasi tes ke HP
node check.mjs --once         # satu kali pengecekan
```
