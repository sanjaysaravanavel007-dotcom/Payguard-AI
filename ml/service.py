import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field
from pathlib import Path
import joblib, json, numpy as np
from train import train, FEATURES, ROOT

app=FastAPI(title='PayGuard ML Service',version='1.0')
MODEL_PATH=ROOT/'models'/'payguard_hybrid.joblib'
model=None
metrics={}
class Tx(BaseModel):
    amount: float=Field(gt=0)
    hour: int=Field(ge=0,le=23)
    personal_avg: float=Field(gt=0)
    amount_ratio: float=Field(gt=0)
    receiver_repeat_24h: int=Field(ge=0)
    tx_count_1h: int=Field(ge=0)
    receiver_known: int=Field(ge=0,le=1)
    text_flag: int=Field(ge=0,le=1)

@app.on_event('startup')
def startup():
    global model,metrics
    if not MODEL_PATH.exists(): metrics=train()
    else:
        model=joblib.load(MODEL_PATH); metrics=json.loads((ROOT/'models'/'metrics.json').read_text())
    if model is None: model=joblib.load(MODEL_PATH)

@app.get('/health')
def health(): return {'ok':True,'model_loaded':model is not None,'model':'RandomForest + IsolationForest','metrics':{k:metrics.get(k) for k in ['rows','synthetic_rows','public_rows','roc_auc','label_caveat']}}

@app.post('/predict')
def predict(tx:Tx):
    if model is None: raise HTTPException(503,'Model is not ready')
    x=np.array([[getattr(tx,f) for f in FEATURES]],dtype=float)
    bundle=model
    ml_prob=float(bundle['rf'].predict_proba(x)[0][1])
    iso_raw=float(bundle['iso'].decision_function(x)[0])
    # Convert anomaly decision score to a bounded display signal. This is not a calibrated probability.
    anomaly=float(np.clip(50-iso_raw*35,0,100))
    ml_score=float(np.clip(0.75*ml_prob*100+0.25*anomaly,0,100))
    return {'ml_score':round(ml_score,1),'rf_score':round(ml_prob*100,1),'anomaly_score':round(anomaly,1),'model_version':'rf-iforest-v1','explanation':{'amount_ratio':tx.amount_ratio,'hour':tx.hour,'receiver_repeat_24h':tx.receiver_repeat_24h,'tx_count_1h':tx.tx_count_1h,'receiver_known':tx.receiver_known,'text_flag':tx.text_flag},'caveat':'ML score is a prototype risk signal, not a calibrated probability or a fraud determination.'}

@app.post('/retrain')
def retrain():
    global model,metrics
    metrics=train();model=joblib.load(MODEL_PATH)
    return {'ok':True,'metrics':metrics}
