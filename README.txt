PAYGUARD AI — HYBRID MACHINE-LEARNING PROTOTYPE
================================================

WHAT IS INCLUDED
- Node.js + Express backend
- SQLite database (data/payguard.db), WAL mode and permanent transaction storage
- Python FastAPI ML service
- Random Forest supervised classifier + Isolation Forest anomaly detector
- Rule engine: sender's successful-payment average, payment ratio, same sender/same receiver repeat within 24 hours, transaction velocity, first-time receiver and message keywords
- Web dashboard, custom transaction analysis, saved history and 100 synthetic sample people
- Optional adapter for Kaggle Credit Card Fraud Detection creditcard.csv

IMPORTANT MODEL/DATASET HONESTY
The built-in 10,000-row synthetic training set (100 simulated people x 100 simulated transactions) uses programmatically generated proxy labels. These are NOT human-verified fraud labels and do not demonstrate real-world fraud accuracy. The held-out metrics measure performance on simulated labels only. Do not use this prototype to automatically block payments or make financial decisions.

The optional public dataset adapter expects a CSV with Amount, Time and Class columns, such as the Kaggle Credit Card Fraud Detection dataset. It adapts missing UPI-specific behavioural fields (sender averages, receiver repeats, etc.) using proxy values. This makes the public dataset useful as an additional demonstration source, but it is not true UPI behavioural data. Ensure you have the right to use the dataset and comply with its licence/terms.

HYBRID SCORE
Rule score (0-100) is combined with ML score (0-100):
Final = round(0.60 * rule_score + 0.40 * ML_score).
ML score = 75% Random Forest class score + 25% Isolation Forest anomaly signal.
When the Python service is unavailable, the backend uses rule score only and clearly marks the result as a rules-only fallback. Scores are prototype risk signals, NOT calibrated fraud probabilities.

WINDOWS SETUP (PowerShell)
1. Install Node.js LTS and Python 3.10–3.12. During Python setup, enable Add Python to PATH.
2. Extract this folder, e.g. C:\PayGuard_AI_ML.
3. Open the folder in VS Code.
4. Open Terminal > New Terminal and run:
   npm.cmd install
5. Create Python virtual environment:
   py -3 -m venv .venv
6. Activate it in PowerShell:
   .\.venv\Scripts\Activate.ps1
   If script execution is blocked, use Command Prompt instead, or run:
   Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
   Then activate again.
7. Install Python libraries:
   python -m pip install --upgrade pip
   pip install -r requirements.txt
8. (Optional public dataset) Download the Kaggle Credit Card Fraud Detection CSV named creditcard.csv. Place it in this project folder and set the environment variable before starting the ML service:
   $env:PAYGUARD_PUBLIC_CSV = (Resolve-Path .\creditcard.csv).Path
   Without this file, the system trains on synthetic data only.
9. Start the Python ML service in Terminal 1:
   python -m uvicorn ml.service:app --host 127.0.0.1 --port 8000
   Wait until it reports startup complete. First startup trains the model and may take a minute.
10. Open a SECOND VS Code terminal in the project folder. If using the venv, activate it there too only if desired; Node does not need it. Start Node:
   npm.cmd start
11. Open http://localhost:3000 in your browser.

DAILY STARTUP
Terminal 1: activate venv, then python -m uvicorn ml.service:app --host 127.0.0.1 --port 8000
Terminal 2: npm.cmd start
Open http://localhost:3000.

OPTIONAL PUBLIC DATASET RETRAIN
Stop the Python service (Ctrl+C). Set PAYGUARD_PUBLIC_CSV to the absolute CSV path in that terminal, then restart the Python service. The training script combines the public data with the synthetic sample and writes models/payguard_hybrid.joblib and models/metrics.json. To retrain after changing the data, delete those two model files before restart, or call POST http://127.0.0.1:8000/retrain.

DATABASE
SQLite file: data/payguard.db. The first server startup creates 100 sample people and 1,000 synthetic historical transactions. Seeding happens only when the people table is empty. Submitted transactions are permanently stored. Back up the data folder before making manual changes.

API
GET  /api/health
GET  /api/metrics
GET  /api/people
GET  /api/transactions
POST /api/transactions
Python ML service:
GET  http://127.0.0.1:8000/health
POST http://127.0.0.1:8000/predict
POST http://127.0.0.1:8000/retrain

SECURITY / PRODUCTION NOTES
- This is a local educational prototype. Add authentication, authorization, CSRF protection, request rate limits, audit logs, encryption/key management, backups and secure deployment before exposing it to a network.
- Do not upload personal/payment information to public datasets or services without legal authority and consent.
- Review model drift, false positives, precision/recall, calibration and fairness before any operational use.
- Human review must remain in the loop. Never automatically decline or freeze payments based solely on this score.
