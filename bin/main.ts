#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import 'source-map-support/register';
import { HubVpcStack } from '../stacks/hub-vpc-stack';
import { SpokeVpcStack } from '../stacks/spoke-vpc-stack';

const app = new cdk.App({});

const env = {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
};

const hubStack = new HubVpcStack(app, 'Hub', {
    env,
    interfaceServices: [
        cdk.aws_ec2.InterfaceVpcEndpointAwsService.EC2_MESSAGES,
        cdk.aws_ec2.InterfaceVpcEndpointAwsService.SSM_MESSAGES,
        cdk.aws_ec2.InterfaceVpcEndpointAwsService.SSM,
    ],
});
new SpokeVpcStack(app, 'Spoke', {
    assocRole: hubStack.assocRole,
    cidrBlock: '172.16.0.0/20',
    env,
    hostedZones: hubStack.hostedZones,
    transitGateway: hubStack.transitGateway,
});
